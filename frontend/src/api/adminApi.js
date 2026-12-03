import client from './axiosClient';

export const adminApi = {
  metrics: () =>
    client.get('/api/admin-dashboard/metrics/').then((r) => r.data),

  // What the dashboard's status indicator reads. Answers 200 even when
  // checks fail — the body says which. A rejected promise means the server
  // or the database could not be reached at all, which is itself Down.
  health: () =>
    client.get('/api/admin-dashboard/health/').then((r) => r.data),

  roles: () =>
    client.get('/api/admin-dashboard/roles/').then((r) => r.data),

  users: {
    list: (params) =>
      client.get('/api/admin-dashboard/users/', { params }).then((r) => r.data),

    // data: first_name, middle_initial, last_name, suffix, email, phone,
    // position, role_id, assigned_barangay_id. The server assigns employee_id.
    create: (data) =>
      client.post('/api/admin-dashboard/users/', data).then((r) => r.data),

    // { System_Admin: 'ADMIN-0005', DRRMO_Officer: 'DRRMO-0012', ... }:
    // the ID each role's next new account will get, shown in the form.
    nextEmployeeIds: () =>
      client.get('/api/admin-dashboard/users/next-employee-ids/').then((r) => r.data),

    update: (id, data) =>
      client.put(`/api/admin-dashboard/users/${id}/`, data).then((r) => r.data),

    deactivate: (id) =>
      client.delete(`/api/admin-dashboard/users/${id}/`).then((r) => r.data),

    resetPassword: (id) =>
      client.post(`/api/admin-dashboard/users/${id}/reset-password/`).then((r) => r.data),

    // Email a new set-your-password link to an account still waiting for one
    resendInvite: (id) =>
      client.post(`/api/admin-dashboard/users/${id}/resend-invite/`).then((r) => r.data),
    // Lift a lock or block from wrong passwords; the password stays
    unlock: (id) =>
      client.post(`/api/admin-dashboard/users/${id}/unlock/`).then((r) => r.data),
  },
  // Networks blocked or refused for new devices, or with failed sign-ins lately,
  // with the accounts tried from each
  networks: {
    list: () => client.get('/api/admin-dashboard/networks/').then((r) => r.data),
    block: (ip) => client.post('/api/admin-dashboard/networks/block/', { ip }).then((r) => r.data),
    unblock: (ip) => client.post('/api/admin-dashboard/networks/unblock/', { ip }).then((r) => r.data),
  },

  logs: (params) =>
    client.get('/api/admin-dashboard/logs/', { params }).then((r) => r.data),

  // Notification and alert monitoring (WBS 3.8.5).
  // params: days (1-90), severity, page
  alerts: (params) =>
    client.get('/api/admin-dashboard/alerts/', { params }).then((r) => r.data),

  // System configuration panel (F8): limits with current value, default and range
  settings: () =>
    client.get('/api/admin-dashboard/settings/').then((r) => r.data),
  // values: { 'auth.lock_minutes': 30, ... }
  saveSettings: (values) =>
    client.put('/api/admin-dashboard/settings/', { values }).then((r) => r.data),
};