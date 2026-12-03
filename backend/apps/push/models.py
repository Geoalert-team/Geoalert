import uuid

from django.conf import settings
from django.contrib.postgres.fields import ArrayField
from django.db import models


class PushSubscription(models.Model):
    """One browser's push address, with its keys and the alerts it picked."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    endpoint = models.TextField(unique=True)
    p256dh = models.TextField()
    auth = models.TextField()
    # Set for staff, null for residents (who store no personal data).
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True,
        on_delete=models.CASCADE, related_name='push_subscriptions',
    )
    barangay_ids = ArrayField(models.IntegerField(), default=list, blank=True)
    all_city = models.BooleanField(default=False)
    # Empty means every hazard type.
    hazard_type_ids = ArrayField(models.IntegerField(), default=list, blank=True)
    failures = models.IntegerField(default=0)
    # Alarm keys ('<zone id>:<severity>') this device has seen: tapped, swiped
    # away, or stopped on the site. Their reminders skip it. The latest few only.
    seen_keys = ArrayField(models.CharField(max_length=64), default=list, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    last_sent_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'push_subscription'


class PushMessage(models.Model):
    """The send log and outbox: one row per push to send."""

    # remind: an alert sent again (outbox.REMINDERS times) so a closed site's phone sounds again
    KIND_CHOICES = [('alert', 'alert'), ('clear', 'clear'), ('test', 'test'), ('remind', 'remind')]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    kind = models.CharField(max_length=10, choices=KIND_CHOICES)
    hazard_zone = models.ForeignKey(
        'hazards.HazardZone', null=True, blank=True,
        on_delete=models.SET_NULL, related_name='+',
    )
    hazard_alert = models.ForeignKey(
        'hazards.HazardAlert', null=True, blank=True,
        on_delete=models.SET_NULL, related_name='+',
    )
    # title, body, url, tag, alarm {sound, key}, severity
    payload = models.JSONField()
    # The staff recipients.
    user_ids = models.JSONField(default=list, blank=True)
    # Residents to reach.
    barangay_ids = ArrayField(models.IntegerField(), default=list, blank=True)
    hazard_type_id = models.IntegerField(null=True, blank=True)
    # Only for a test push to one device.
    subscription = models.ForeignKey(
        PushSubscription, null=True, blank=True,
        on_delete=models.CASCADE, related_name='+',
    )
    created_at = models.DateTimeField(auto_now_add=True)
    # Not sent before this (a reminder's time); null means at once
    send_after = models.DateTimeField(null=True, blank=True)
    claimed_at = models.DateTimeField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    attempts = models.IntegerField(default=0)
    delivered = models.IntegerField(default=0)
    failed = models.IntegerField(default=0)
    removed = models.IntegerField(default=0)
    last_error = models.TextField(blank=True, default='')

    class Meta:
        db_table = 'push_message'
