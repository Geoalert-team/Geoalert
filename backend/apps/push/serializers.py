import base64
import binascii
import ipaddress
import re
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.asymmetric import ec
from rest_framework import serializers

from apps.barangays.models import Barangay
from apps.hazards.models import HazardType

MAX_ENDPOINT_LENGTH = 1000

# Push services a browser can hand us. An exact host, or '*.' for any subdomain.
ALLOWED_HOSTS = (
    'fcm.googleapis.com',
    '*.push.services.mozilla.com',
    'web.push.apple.com',
    '*.notify.windows.com',
)

_B64URL = re.compile(r'^[A-Za-z0-9_-]+$')
_HOST_LABEL = re.compile(r'^[a-z0-9]([a-z0-9-]*[a-z0-9])?$')


def _host_allowed(host):
    for pattern in ALLOWED_HOSTS:
        if pattern.startswith('*.'):
            suffix = pattern[1:]  # '.push.services.mozilla.com'
            if host.endswith(suffix) and len(host) > len(suffix):
                prefix = host[:-len(suffix)]
                if all(_HOST_LABEL.match(label) for label in prefix.split('.')):
                    return True
        elif host == pattern:
            return True
    return False


def valid_push_endpoint(url):
    """True only for an https URL on a known push service (never an IP, port or userinfo)."""
    if not isinstance(url, str) or not url or len(url) > MAX_ENDPOINT_LENGTH:
        return False
    if not url.isascii() or any(c.isspace() or ord(c) < 32 or c == '\\' for c in url):
        return False
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    if parts.scheme != 'https' or port is not None:
        return False
    # Anything before an '@' is userinfo: 'https://fcm.googleapis.com@evil.example/'.
    if '@' in parts.netloc:
        return False
    host = parts.hostname
    # hostname lowercases; a netloc that differs in any other way (a trailing
    # dot is kept, brackets are not) is refused.
    if not host or host != parts.netloc.lower():
        return False
    try:
        ipaddress.ip_address(host)
        return False
    except ValueError:
        pass
    return _host_allowed(host)


def _key_bytes(value, length, name):
    if not isinstance(value, str) or not _B64URL.match(value):
        raise serializers.ValidationError(f'{name} must be base64url.')
    try:
        raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
    except (binascii.Error, ValueError):
        raise serializers.ValidationError(f'{name} must be base64url.')
    if len(raw) != length:
        raise serializers.ValidationError(f'{name} has the wrong length.')
    return value


def _is_p256_point(value):
    """True when the base64url value is an uncompressed point on the P-256 curve."""
    raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)
    except ValueError:
        return False
    return True


class EndpointField(serializers.CharField):
    def __init__(self, **kwargs):
        kwargs.setdefault('max_length', MAX_ENDPOINT_LENGTH)
        super().__init__(**kwargs)

    def to_internal_value(self, data):
        value = super().to_internal_value(data)
        if not valid_push_endpoint(value):
            raise serializers.ValidationError('This is not a supported push endpoint.')
        return value


class KeysSerializer(serializers.Serializer):
    p256dh = serializers.CharField(max_length=200)
    auth = serializers.CharField(max_length=100)

    def validate_p256dh(self, value):
        value = _key_bytes(value, 65, 'p256dh')
        # A 65-byte value off the curve would fail at every send and never be pruned
        if not _is_p256_point(value):
            raise serializers.ValidationError('p256dh is not a valid P-256 key.')
        return value

    def validate_auth(self, value):
        return _key_bytes(value, 16, 'auth')


class SubscribeSerializer(serializers.Serializer):
    endpoint = EndpointField()
    keys = KeysSerializer()
    barangays = serializers.ListField(
        child=serializers.IntegerField(), required=False, default=list, max_length=200)
    hazard_types = serializers.ListField(
        child=serializers.IntegerField(), required=False, default=list, max_length=50)
    all_city = serializers.BooleanField(required=False, default=False)

    def validate_barangays(self, value):
        ids = sorted(set(value))
        if Barangay.objects.filter(pk__in=ids).count() != len(ids):
            raise serializers.ValidationError('Unknown barangay.')
        return ids

    def validate_hazard_types(self, value):
        ids = sorted(set(value))
        if HazardType.objects.filter(pk__in=ids).count() != len(ids):
            raise serializers.ValidationError('Unknown hazard type.')
        return ids

    def validate(self, attrs):
        user = self.context.get('user')
        if user is not None and user.is_authenticated:
            # Signed-in users are reached through their account; picks don't apply.
            attrs['barangays'] = []
            attrs['hazard_types'] = []
            attrs['all_city'] = False
        elif not attrs['barangays'] and not attrs['all_city']:
            raise serializers.ValidationError('Pick a barangay or all of the city.')
        return attrs


class EndpointSerializer(serializers.Serializer):
    endpoint = serializers.CharField(max_length=MAX_ENDPOINT_LENGTH)


# An alert's alarm key: '<zone id>:<severity>'. All-clears and tests have no reminders.
ALERT_KEY = r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(Red|Orange|Green)$'
MAX_SEEN_KEYS = 20


class SeenSerializer(serializers.Serializer):
    endpoint = serializers.CharField(max_length=MAX_ENDPOINT_LENGTH)
    keys = serializers.ListField(
        child=serializers.RegexField(ALERT_KEY, max_length=64),
        min_length=1, max_length=MAX_SEEN_KEYS,
    )


class TestPushSerializer(serializers.Serializer):
    endpoint = serializers.CharField(max_length=MAX_ENDPOINT_LENGTH)
    delay_seconds = serializers.IntegerField(min_value=0, max_value=30, required=False, default=0)
