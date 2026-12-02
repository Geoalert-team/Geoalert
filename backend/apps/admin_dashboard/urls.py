from django.urls import path
from apps.admin_dashboard.views import (
    DashboardMetricsView,
    UserListCreateView,
    UserDetailView,
    NextEmployeeIdsView,
    ResetPasswordView,
    UnlockUserView,
    BlockedNetworksView,
    UnblockNetworkView,
    ResendInviteView,
    AuditLogListView,
    AlertMonitorView,
    SystemHealthView,
    RolesListView,
    SystemSettingsView,
)

urlpatterns = [
    path('metrics/',                        DashboardMetricsView.as_view(),  name='admin-metrics'),
    path('health/',                         SystemHealthView.as_view(),      name='admin-health'),
    path('settings/',                       SystemSettingsView.as_view(),    name='admin-settings'),
    path('roles/',                          RolesListView.as_view(),         name='admin-roles'),
    path('users/',                          UserListCreateView.as_view(),    name='admin-users'),
    path('users/next-employee-ids/',        NextEmployeeIdsView.as_view(),   name='admin-next-employee-ids'),
    path('users/<uuid:pk>/',                UserDetailView.as_view(),        name='admin-user-detail'),
    path('users/<uuid:pk>/reset-password/', ResetPasswordView.as_view(),     name='admin-reset-password'),
    path('users/<uuid:pk>/unlock/',         UnlockUserView.as_view(),        name='admin-unlock-user'),
    path('networks/',                       BlockedNetworksView.as_view(),   name='admin-networks'),
    path('networks/unblock/',               UnblockNetworkView.as_view(),    name='admin-unblock-network'),
    path('users/<uuid:pk>/resend-invite/',  ResendInviteView.as_view(),      name='admin-resend-invite'),
    path('logs/',                           AuditLogListView.as_view(),      name='admin-logs'),
    path('alerts/',                         AlertMonitorView.as_view(),      name='admin-alerts'),
]