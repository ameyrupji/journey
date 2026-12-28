import type { MfeModule, MountContext } from '@maple/mfe-contract';
import { api, money, versionTag } from '../common';

const VERSION = '1.0.0';

/** Checkout 1.0.0: a plain order form. The button does not follow the experiment and there are no developer tools. It owns `/checkout` and `/confirmation`. */
const mod: MfeModule = {
  mount(el: HTMLElement, ctx: MountContext) {
    el.innerHTML = `
      <div id="co-form">
        <h1>Checkout</h1>
        <div class="two">
          <form class="card" id="pay" autocomplete="off">
            <p>Cardholder: <strong id="patient">Jane Doe</strong></p>
            <label>Member ID (sensitive, masked in the replay)
              <input id="ssn" type="text" autocomplete="off" placeholder="000-00-0000">
            </label>
            <div class="actions">
              <button id="go" type="button" class="primary">Place order</button>
            </div>
            <p id="status" role="status" class="muted">idle</p>
          </form>
          <aside class="card">
            <h2>Your cart</h2>
            <ul id="cart" class="plain"></ul>
            <p class="total">Total <strong id="total">$0.00</strong></p>
          </aside>
        </div>
      </div>
      <div id="co-done" hidden>
        <h1>Thank you!</h1>
        <p class="lead">Your order <strong id="order-id"></strong> is confirmed.</p>
        <a href="/catalog" data-route="/catalog">Keep shopping</a>
      </div>
      ${versionTag('checkout', VERSION)}`;
    const $ = <T extends HTMLElement = HTMLElement>(id: string) => el.querySelector<T>(`#${id}`)!;
    let openedAt: number | undefined;

    const feedback = ctx.channel.feedback;
    const taskOutcome = (outcome: 'completed' | 'partial' | 'failed') => {
      feedback.task('checkout', outcome, openedAt ? { durationMs: Math.min(3_600_000, Math.round(performance.now() - openedAt)) } : {});
    };
    const leave = () => {
      if (openedAt === undefined) return;
      taskOutcome('partial');
      openedAt = undefined;
    };
    addEventListener('pagehide', leave);

    const renderCart = () => {
      const items = ctx.cart.items();
      $('cart').innerHTML = items.length
        ? items.map((p) => `<li>${p.name} <span class="muted">${money(p.price)}</span></li>`).join('')
        : '<li class="muted">Your cart is empty.</li>';
      $('total').textContent = money(ctx.cart.total());
    };
    const stopCart = ctx.cart.onChange(renderCart);

    const placeOrder = async () => {
      const status = $('status');
      status.className = 'muted';
      status.textContent = 'submitting';
      ctx.track({ type: 'ui', name: 'checkout.submit', attrs: { items: ctx.cart.items().length } });
      const r = await api('/api/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: ctx.cart.items().length }) });
      if (r.ok) {
        status.className = 'ok';
        status.textContent = 'done';
        const orderId = String((r.body as { orderId?: string }).orderId ?? '');
        $('order-id').textContent = orderId;
        ctx.track({ type: 'ui', name: 'conversion', attrs: { orderId, value: Math.round(ctx.cart.total() * 100) / 100 } });
        taskOutcome('completed');
        openedAt = undefined;
        ctx.cart.clear();
        ctx.navigate('/confirmation');
      } else {
        status.className = 'bad';
        status.textContent = `Payment failed (${r.status}). Please try again.`;
        ctx.track({ type: 'log', name: 'browser.checkout_failed', severity: 'warn', attrs: { status: r.status } });
        taskOutcome('failed');
      }
    };
    const onClick = (e: Event) => {
      if ((e.target as Element).closest('button')?.id === 'go') void placeOrder();
    };
    el.addEventListener('click', onClick);

    const show = (path: string) => {
      const done = path.startsWith('/confirmation');
      $('co-form').hidden = done;
      $('co-done').hidden = !done;
      if (!done) {
        if (openedAt === undefined) openedAt = performance.now();
        renderCart();
      } else {
        leave();
      }
    };
    show(ctx.path);

    return {
      update: show,
      unmount() {
        leave();
        removeEventListener('pagehide', leave);
        el.removeEventListener('click', onClick);
        stopCart();
        el.innerHTML = '';
      },
    };
  },
};

export default mod;
