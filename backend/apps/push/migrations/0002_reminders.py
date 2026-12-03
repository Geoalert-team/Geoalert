# Reminder pushes: an alert is sent again every 2 minutes, 3 more times,
# until the device has seen it or the alert has ended.
#
# seen_keys gets a database default too, as notifications 0004 did: the
# shared database is migrated before the new code is deployed, and the old
# code inserts subscriptions without this field. Django drops the default
# after adding the column, so without this every such insert would fail.
# send_after is nullable, so old code's inserts are fine without one.

import django.contrib.postgres.fields
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('push', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='pushsubscription',
            name='seen_keys',
            field=django.contrib.postgres.fields.ArrayField(base_field=models.CharField(max_length=64), blank=True, default=list, size=None),
        ),
        migrations.RunSQL(
            sql="ALTER TABLE push_subscription ALTER COLUMN seen_keys SET DEFAULT '{}';",
            reverse_sql=migrations.RunSQL.noop,
        ),
        migrations.AddField(
            model_name='pushmessage',
            name='send_after',
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AlterField(
            model_name='pushmessage',
            name='kind',
            field=models.CharField(choices=[('alert', 'alert'), ('clear', 'clear'), ('test', 'test'), ('remind', 'remind')], max_length=10),
        ),
    ]
