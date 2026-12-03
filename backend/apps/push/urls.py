from django.urls import path

from .views import PushKeyView, SeenView, SubscriptionStatusView, SubscriptionView, TestPushView

urlpatterns = [
    path('key/', PushKeyView.as_view()),
    path('subscriptions/', SubscriptionView.as_view()),
    path('subscriptions/status/', SubscriptionStatusView.as_view()),
    path('subscriptions/test/', TestPushView.as_view()),
    path('subscriptions/seen/', SeenView.as_view()),
]
