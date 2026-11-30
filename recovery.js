(async () => {
  'use strict';
  const get = id => document.getElementById(id);
  const decode = s => {
    if (!/^[A-Za-z0-9_-]+$/.test(s)) throw Error('Invalid link');
    return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  };
  try {
    const [version, key, iv, encrypted, extra] = location.hash.slice(1).split('.');
    if (version !== 'r1' || extra !== undefined || !key || !iv || !encrypted || encrypted.length > 20000) throw Error('Invalid link');
    const k = decode(key), nonce = decode(iv);
    if (k.length !== 32 || nonce.length !== 12) throw Error('Invalid link');
    const cryptoKey = await crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt({name:'AES-GCM',iv:nonce}, cryptoKey, decode(encrypted));
    const data = JSON.parse(new TextDecoder().decode(plaintext));
    if (typeof data.name !== 'string' || typeof data.recipient !== 'string' || typeof data.wish !== 'string') throw Error('Invalid data');
    get('name').textContent = data.name;
    get('recipient-name').textContent = data.recipient;
    get('wish').textContent = data.wish;
    get('status').textContent = 'Личный результат восстановлен.';
    get('result').hidden = false;
    get('reveal').addEventListener('click', () => {
      get('recipient').hidden = false;
      get('reveal').hidden = true;
    });
  } catch {
    get('status').textContent = 'Неверная или неполная резервная ссылка. Обратитесь к организатору.';
  }
})();
