// Lens: checkout steps. TEMPLATE: `npm run build` writes build/shopify-pixel.js with your Lens address filled in; paste that one.
// Paste this whole file into Shopify admin > Settings > Customer events > Add custom pixel
// (name it "Lens checkout"), set Permission to "Not required", Save, then Connect.
//
// It tells Lens which checkout step a visit reached. It sends the Lens visit id, the step name and,
// when the order is placed, the order id. No name, email, address or payment detail is sent.
const LENS = '__LENS_URL__';

async function lensStep(step, event) {
  try {
    const raw = await browser.localStorage.getItem('lens_s');
    const sid = raw ? JSON.parse(raw).id : '';
    if (!sid) return;
    const checkout = (event.data && event.data.checkout) || {};
    fetch(LENS, {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ sid: sid, step: step, token: checkout.token || '', order: (checkout.order && checkout.order.id) || '' }),
    });
  } catch (e) {}
}

analytics.subscribe('checkout_started', (e) => lensStep('started', e));
analytics.subscribe('checkout_contact_info_submitted', (e) => lensStep('contact', e));
analytics.subscribe('checkout_address_info_submitted', (e) => lensStep('address', e));
analytics.subscribe('checkout_shipping_info_submitted', (e) => lensStep('shipping', e));
analytics.subscribe('payment_info_submitted', (e) => lensStep('payment', e));
analytics.subscribe('checkout_completed', (e) => lensStep('completed', e));
