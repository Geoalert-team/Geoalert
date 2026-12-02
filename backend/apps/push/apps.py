from django.apps import AppConfig


class PushConfig(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'apps.push'
    label = 'push'
    verbose_name = 'Web Push'
