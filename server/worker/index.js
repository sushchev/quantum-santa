const headers = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self' https://chatgpt.com https://*.chatgpt.com; object-src 'none'; base-uri 'none'; form-action 'self'",
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/santa/')) return santaApi(request, env);
    const page = pages[pathname];
    if (!Object.hasOwn(pages, pathname) || !page) {
      return new Response('Страница не найдена.', { status: 404, headers });
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
    }
    return new Response(request.method === 'HEAD' ? null : page.body, {
      headers: { ...headers, 'Content-Type': page.type, 'Cache-Control': 'no-cache' },
    });
  },
};
