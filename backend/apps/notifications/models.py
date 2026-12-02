import uuid
from django.db import models
from apps.accounts.models import User
from apps.hazards.models import HazardAlert, HazardZone


def alarm_key(zone_id, sound):
    """The same ring seen twice (a poll, then a push) shares this key."""
    return f'{zone_id}:{sound}'


class Notification(models.Model):
    # The bell's tab, icon and title. Set where the notice is written, so
    # rewording a message can't move it to another tab.
    HAZARD, REPORT, SECURITY, ACCOUNT = 'hazard', 'report', 'security', 'account'
    CATEGORIES = [(HAZARD, 'Hazard'), (REPORT, 'Report'), (SECURITY, 'Security'), (ACCOUNT, 'Account')]
    # Which sound a notice plays: the zone's severity for a live hazard,
    # 'clear' for an all clear or a withdrawal, blank for every other notice.
    CLEAR = 'clear'
    ALARMS = [('', 'Silent'), ('Red', 'Red'), ('Orange', 'Orange'), ('Green', 'Green'), (CLEAR, 'Clear')]

    id           = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False, db_column='notf_id')
    hazard_alert = models.ForeignKey(HazardAlert, on_delete=models.CASCADE, null=True, blank=True, related_name='notifications', db_column='notf_hzal_id')
    # The zone a notice is about when it isn't the alert itself: a request
    # for approval, a dispute, a withdrawal. Lets the bell link to it
    # without attaching the notice to the alert and inflating its reach.
    hazard_zone  = models.ForeignKey(HazardZone, on_delete=models.CASCADE, null=True, blank=True, related_name='notices', db_column='notf_hzzn_id')
    recipient    = models.ForeignKey(User, on_delete=models.CASCADE, related_name='notifications', db_column='notf_recipient_id')
    content      = models.TextField(db_column='notf_content')
    category     = models.CharField(max_length=20, choices=CATEGORIES, default=HAZARD, db_column='notf_category')
    alarm        = models.CharField(max_length=10, choices=ALARMS, blank=True, default='', db_column='notf_alarm')
    is_read      = models.BooleanField(default=False, db_column='notf_is_read')
    sent_at      = models.DateTimeField(auto_now_add=True, db_column='notf_sent_at')
    read_at      = models.DateTimeField(null=True, blank=True, db_column='notf_read_at')

    class Meta:
        db_table = 'notification'
        ordering = ['-sent_at']

    def __str__(self):
        return f'{self.recipient} — {"read" if self.is_read else "unread"} — {self.sent_at:%Y-%m-%d %H:%M}'
