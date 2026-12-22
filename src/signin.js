// What a signed-out visitor sees: only a sign-in screen, nothing that says what is in here.
// A bare sign-in page: no product name, no description, no menu. The viewer's page, its script and its
// player files are only handed out to a signed-in browser (see route() in index.js).
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Sign in</title>
<style>
  html, body { height: 100%; }
  body { margin: 0; display: flex; align-items: center; justify-content: center; background: #f4f4f2; color: #1c1f1c; font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  form { background: #fff; border: 1px solid #e2e2de; border-radius: 10px; padding: 24px; width: min(340px, 88vw); display: grid; gap: 12px; }
  label { font-weight: 600; font-size: 16px; }
  input { border: 1px solid #cfcfca; border-radius: 6px; padding: 10px 12px; font: inherit; }
  button { background: #1c1f1c; color: #fff; border: 0; border-radius: 6px; padding: 10px 14px; font: inherit; font-weight: 600; cursor: pointer; }
  #e { color: #b3382c; font-size: 13px; min-height: 18px; }
</style>
</head>
<body>
<form id="f">
  <label for="k">Sign in</label>
  <input type="password" id="k" autocomplete="current-password" placeholder="Key" autofocus>
  <span id="e" role="alert"></span>
  <button>Continue</button>
</form>
<script src="/signin.js"></script>
</body>
</html>
`;

export const signInPage = (head) =>
  new Response(head ? null : PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
