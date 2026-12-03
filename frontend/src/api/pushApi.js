import client, { BACKGROUND } from './axiosClient';

export const pushApi = {
  // Called on every page load, so a background request (keeps no session alive).
  // Answers { enabled, public_key }; public_key is '' when push is off.
  key: () => client.get('/api/push/key/', BACKGROUND).then((r) => r.data),
  subscribe: (body) => client.post('/api/push/subscriptions/', body).then((r) => r.data),
  // { subscribed, staff, yours }: whether the server has this browser's subscription
  status: (endpoint) =>
    client.post('/api/push/subscriptions/status/', { endpoint }).then((r) => r.data),
  unsubscribe: (endpoint) =>
    client.delete('/api/push/subscriptions/', { data: { endpoint } }).then((r) => r.data),
  // This device has seen these alerts (alarm keys): their reminder pushes skip it
  seen: (endpoint, keys) =>
    client.post('/api/push/subscriptions/seen/', { endpoint, keys }, BACKGROUND).then((r) => r.data),
  test: (endpoint, delaySeconds) =>
    client
      .post('/api/push/subscriptions/test/', { endpoint, delay_seconds: delaySeconds })
      .then((r) => r.data),
};
