import uuid

from django.conf import settings
from rest_framework import status
from rest_framework.authentication import SessionAuthentication
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView

from utils.login_throttle import throttle_ip
from utils.security_cache import security_cache

from .config import push_enabled
from .models import PushSubscription
from .outbox import queue_push
from .serializers import EndpointSerializer, SubscribeSerializer, TestPushSerializer

OFF = {'detail': 'Push is not available.'}


class PushThrottle(ScopedRateThrottle):
    """
    The scoped rate throttle, counted the way sign-ins are: per the address
    throttle_ip trusts (a forged X-Forwarded-For can't pick a fresh bucket),
    in the security cache (the public map can't fill it and flush the counts).
    """
    cache = property(lambda self: security_cache())

    def get_ident(self, request):
        return throttle_ip(request)


class PushBaseView(APIView):
    authentication_classes = [SessionAuthentication]
    permission_classes = [AllowAny]
    throttle_classes = [PushThrottle]


class PushKeyView(PushBaseView):
    throttle_classes = []

    def get(self, request):
        enabled = push_enabled()
        return Response({
            'enabled': enabled,
            'public_key': settings.VAPID_PUBLIC_KEY if enabled else '',
        })


class SubscriptionView(PushBaseView):
    throttle_scope = 'push-subscribe'

    def post(self, request):
        if not push_enabled():
            return Response(OFF, status=status.HTTP_503_SERVICE_UNAVAILABLE)
        ser = SubscribeSerializer(data=request.data, context={'user': request.user})
        ser.is_valid(raise_exception=True)
        data = ser.validated_data
        user = request.user if request.user.is_authenticated else None
        _, created = PushSubscription.objects.update_or_create(
            endpoint=data['endpoint'],
            defaults={
                'p256dh': data['keys']['p256dh'],
                'auth': data['keys']['auth'],
                'user': user,
                'barangay_ids': data['barangays'],
                'hazard_type_ids': data['hazard_types'],
                'all_city': data['all_city'],
                'failures': 0,
            },
        )
        return Response({'ok': True},
                        status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

    def delete(self, request):
        ser = EndpointSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        PushSubscription.objects.filter(endpoint=ser.validated_data['endpoint']).delete()
        return Response(status=status.HTTP_204_NO_CONTENT)


class TestPushView(PushBaseView):
    throttle_scope = 'push-test'

    def post(self, request):
        if not push_enabled():
            return Response(OFF, status=status.HTTP_503_SERVICE_UNAVAILABLE)
        ser = TestPushSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        sub = PushSubscription.objects.filter(endpoint=ser.validated_data['endpoint']).first()
        if sub is None:
            return Response({'detail': 'Unknown subscription.'}, status=status.HTTP_404_NOT_FOUND)
        queue_push(
            'test',
            {
                'title': 'GeoAlert test alert',
                'body': 'Alerts are working on this device.',
                'alarm': {'sound': 'Green', 'key': f'test:{uuid.uuid4()}'},
            },
            subscription=sub,
            delay_seconds=ser.validated_data['delay_seconds'],
        )
        return Response({'ok': True}, status=status.HTTP_202_ACCEPTED)
