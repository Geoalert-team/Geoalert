import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.join(__dirname, '../../public/push-sw.js'), 'utf8');

function loadWorker(clientList = []) {
  const handlers = {};
  const self = {
    location: { origin: 'https://geoalert.test' },
    registration: { showNotification: jest.fn().mockResolvedValue(undefined) },
    clients: {
      matchAll: jest.fn().mockResolvedValue(clientList),
      openWindow: jest.fn().mockResolvedValue(null),
    },
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  new Function('self', source)(self);
  return { self, handlers };
}

const waiter = () => {
  const ref = {};
  ref.waitUntil = (p) => { ref.promise = p; };
  return ref;
};

describe('push-sw.js', () => {
  it('a push shows the notification and tells open tabs', async () => {
    const tab = { postMessage: jest.fn() };
    const { self, handlers } = loadWorker([tab]);
    const payload = {
      title: 'Red alert', body: 'Flood', url: '/map', tag: 'z1', severity: 'Red',
      alarm: { sound: 'siren', key: '1:Red', type: 'Flood' }, require_interaction: true, renotify: true,
    };
    const ev = waiter();
    ev.data = { json: () => payload };
    handlers.push(ev);
    await ev.promise;
    expect(self.registration.showNotification).toHaveBeenCalledWith('Red alert', {
      body: 'Flood', tag: 'z1', renotify: true, requireInteraction: true,
      icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
      data: { url: '/map', alarm: payload.alarm },
    });
    expect(self.clients.matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
    expect(tab.postMessage).toHaveBeenCalledWith({
      type: 'geoalert-alarm', alarm: payload.alarm, title: 'Red alert', body: 'Flood', url: '/map',
    });
  });

  it('a click focuses an open tab or opens the link', async () => {
    const tab = {
      url: 'https://geoalert.test/home',
      focus: jest.fn().mockResolvedValue(undefined),
      navigate: jest.fn().mockResolvedValue(undefined),
    };
    const close = jest.fn();
    let { self, handlers } = loadWorker([tab]);
    let ev = waiter();
    ev.notification = { close, data: { url: '/map' } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(close).toHaveBeenCalled();
    expect(tab.focus).toHaveBeenCalled();
    expect(tab.navigate).toHaveBeenCalledWith('https://geoalert.test/map');
    expect(self.clients.openWindow).not.toHaveBeenCalled();

    ({ self, handlers } = loadWorker([{ url: 'https://other.example/', focus: jest.fn() }]));
    ev = waiter();
    ev.notification = { close, data: { url: '/map' } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(self.clients.openWindow).toHaveBeenCalledWith('https://geoalert.test/map');
  });

  it('a click on a link to another site opens the home page instead', async () => {
    const close = jest.fn();
    for (const bad of ['https://evil.example/', 'http://[bad']) {
      let { self, handlers } = loadWorker([]);
      let ev = waiter();
      ev.notification = { close, data: { url: bad } };
      handlers.notificationclick(ev);
      await ev.promise;
      expect(self.clients.openWindow).toHaveBeenCalledWith('https://geoalert.test/');
    }
    const tab = {
      url: 'https://geoalert.test/map',
      focus: jest.fn().mockResolvedValue(undefined),
      navigate: jest.fn().mockResolvedValue(undefined),
    };
    const { handlers } = loadWorker([tab]);
    const ev = waiter();
    ev.notification = { close, data: { url: 'https://evil.example/' } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(tab.navigate).toHaveBeenCalledWith('https://geoalert.test/');
  });
});

describe('push-sw.js: the page a tap opens knows the alarm was seen', () => {
  const zone = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
  const alarm = { sound: 'Red', key: `${zone}:Red` };
  const seen = `alarm_seen=${encodeURIComponent(`${zone}:Red`)}`;

  it('a new window opens with the alarm key in its address', async () => {
    const { self, handlers } = loadWorker([]);
    const ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: `/map?zone=${zone}`, alarm } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(self.clients.openWindow).toHaveBeenCalledWith(`https://geoalert.test/map?zone=${zone}&${seen}`);
  });

  it('an open tab is sent to the link with the key; one already there is only focused', async () => {
    const tab = {
      url: 'https://geoalert.test/home',
      focus: jest.fn().mockResolvedValue(undefined),
      navigate: jest.fn().mockResolvedValue(undefined),
    };
    let { handlers } = loadWorker([tab]);
    let ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: '/', alarm } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(tab.navigate).toHaveBeenCalledWith(`https://geoalert.test/?${seen}`);

    const there = { ...tab, url: `https://geoalert.test/map?zone=${zone}`, navigate: jest.fn() };
    ({ handlers } = loadWorker([there]));
    ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: `/map?zone=${zone}`, alarm } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(there.focus).toHaveBeenCalled();
    expect(there.navigate).not.toHaveBeenCalled();
  });

  it('the key never takes a link off this site, and goes before a #hash', async () => {
    let { self, handlers } = loadWorker([]);
    let ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: 'https://evil.example/x', alarm } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(self.clients.openWindow).toHaveBeenCalledWith(`https://geoalert.test/?${seen}`);

    ({ self, handlers } = loadWorker([]));
    ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: '/what-to-do#flood', alarm: { sound: 'Green', key: `test:${zone}` } } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(self.clients.openWindow).toHaveBeenCalledWith(
      `https://geoalert.test/what-to-do?alarm_seen=${encodeURIComponent(`test:${zone}`)}#flood`,
    );
  });
});

describe('push-sw.js: a tapped or swiped-away alert is seen, so its reminders stop', () => {
  const zone = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
  function worker(tabs = []) {
    const loaded = loadWorker(tabs);
    loaded.self.registration.pushManager = { getSubscription: jest.fn().mockResolvedValue({ endpoint }) };
    loaded.self.fetch = jest.fn().mockResolvedValue({ ok: true });
    return loaded;
  }
  const told = (key) => ['/api/push/subscriptions/seen/', {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, keys: [key] }),
  }];

  it('swiping an alert away tells the server, without cookies', async () => {
    const { self, handlers } = worker();
    const ev = waiter();
    ev.notification = { data: { url: '/', alarm: { sound: 'Orange', key: `${zone}:Orange` } } };
    handlers.notificationclose(ev);
    await ev.promise;
    expect(self.fetch).toHaveBeenCalledWith(...told(`${zone}:Orange`));
  });

  it('tapping an alert tells the server and still opens the page', async () => {
    const { self, handlers } = worker();
    const ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: '/map', alarm: { sound: 'Red', key: `${zone}:Red` } } };
    handlers.notificationclick(ev);
    await ev.promise;
    expect(self.fetch).toHaveBeenCalledWith(...told(`${zone}:Red`));
    expect(self.clients.openWindow).toHaveBeenCalled();
  });

  it('all-clears, tests and notifications without a key tell nothing', async () => {
    const { self, handlers } = worker();
    for (const alarm of [{ sound: 'clear', key: `${zone}:clear` }, { sound: 'Green', key: `test:${zone}` }, null]) {
      const ev = waiter();
      ev.notification = { data: { url: '/', alarm } };
      handlers.notificationclose(ev);
      await ev.promise;
    }
    expect(self.fetch).not.toHaveBeenCalled();
  });

  it('a failed request never fails the tap', async () => {
    const { self, handlers } = worker();
    self.fetch.mockRejectedValue(new TypeError('offline'));
    const ev = waiter();
    ev.notification = { close: jest.fn(), data: { url: '/map', alarm: { sound: 'Red', key: `${zone}:Red` } } };
    handlers.notificationclick(ev);
    await expect(ev.promise).resolves.toBeDefined();
    expect(self.clients.openWindow).toHaveBeenCalled();

    self.registration.pushManager.getSubscription.mockResolvedValue(null);
    self.fetch.mockClear();
    const close = waiter();
    close.notification = { data: { alarm: { sound: 'Red', key: `${zone}:Red` } } };
    handlers.notificationclose(close);
    await close.promise;
    expect(self.fetch).not.toHaveBeenCalled();
  });
});
