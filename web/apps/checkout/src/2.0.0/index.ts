import type { MfeModule, MountContext } from '@maple/mfe-contract';
import { api, askInTurn, money, versionTag } from '../common';

const VERSION = '2.0.0';

/**
 * Checkout 2.0.0: the order form with the place-order-button experiment (a flag of this micro app) and the developer tools (simulate an outage, a
 * burst of orders, a UI error). It owns `/checkout` and `/confirmation`. The task outcome (completed, failed, partial) is recorded by itself.
 */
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
            <p class="small"><button id="promo" type="button">Apply promo code</button> <span class="muted">(not wired up yet: a dead click, for the heat map demo)</span></p>
            <div class="actions">
              <button id="go" type="button" class="primary">Place order</button>
              <button id="outage" type="button">Place order (simulate outage)</button>
            </div>
            <p id="status" role="status" class="muted">idle</p>
          </form>
          <aside class="card">
            <h2>Your cart</h2>
            <ul id="cart" class="plain"></ul>
            <p class="total">Total <strong id="total">$0.00</strong></p>
            <hr>
            <h2>Try the tools</h2>
            <div class="actions">
              <button id="burst" type="button">Send 20 quick orders</button>
              <button id="boom" type="button" class="danger">Trigger UI error</button>
            </div>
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
    let stopped = false;
    let openedAt: number | undefined; // set while the visitor is in the checkout and has not ordered

    // ---- the task: completed when an order goes through, failed when the order call errors, partial when the visitor leaves without ordering
    const feedback = ctx.channel.feedback;
    const taskOutcome = (outcome: 'completed' | 'partial' | 'failed') => {
      feedback.task('checkout', outcome, openedAt ? { durationMs: Math.min(3_600_000, Math.round(performance.now() - openedAt)) } : {});
    };
    const leave = () => {
      if (openedAt === undefined) return;
      taskOutcome('partial'); // there was no order
      openedAt = undefined;
    };
    addEventListener('pagehide', leave); // a closed tab is a visitor who left without ordering (best effort)

    // ---- the experiment: the flag `place-order-button` changes the order button; the first read of a variant records an exposure
    const applyFlags = () => {
      const go = $('go');
      if (el.querySelector<HTMLElement>('#co-form')!.hidden) return;
      const variant = ctx.channel.flag('place-order-button', 'control');
      go.dataset.variant = variant;
      go.textContent = variant === 'green' ? 'Complete purchase' : 'Place order';
      go.classList.toggle('green', variant === 'green');
    };
    const stopFlags = ctx.journey.onFlags(applyFlags);

    const renderCart = () => {
      const items = ctx.cart.items();
      $('cart').innerHTML = items.length
        ? items.map((p) => `<li>${p.name} <span class="muted">${money(p.price)}</span></li>`).join('')
        : '<li class="muted">Your cart is empty.</li>';
      $('total').textContent = money(ctx.cart.total());
    };
    const stopCart = ctx.cart.onChange(renderCart);

    const placeOrder = async (fail = false) => {
      const status = $('status');
      status.className = 'muted';
      status.textContent = 'submitting';
      ctx.track({ type: 'ui', name: 'checkout.submit', attrs: { items: ctx.cart.items().length, simulatedOutage: fail } });
      const r = await api(fail ? '/api/checkout?fail=1' : '/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: ctx.cart.items().length }),
      });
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
        // ask how satisfied they were, how easy the checkout was and how likely they are to recommend us, one at a time: each at most once
        // every 90 days per visitor (see the Feedback page)
        window.setTimeout(() => {
          if (stopped) return;
          askInTurn(
            [
              { selector: '[data-journey-csat]', show: () => feedback.prompt({ kind: 'csat', subject: 'checkout', question: 'How satisfied were you with your order today?' }) },
              { selector: '[data-journey-ces]', show: () => feedback.prompt({ kind: 'ces', task: 'checkout', question: 'It was easy to place my order.' }) },
              { selector: '[data-journey-nps]', show: () => feedback.prompt() },
            ],
            () => stopped,
          );
        }, 1500);
      } else {
        status.className = 'bad';
        status.textContent = `Payment failed (${r.status}). Please try again.`;
        console.warn('[Maple] payment provider unavailable, offering retry');
        console.error(`Checkout failed with HTTP ${r.status}`);
        ctx.track({ type: 'log', name: 'browser.checkout_failed', severity: 'warn', attrs: { status: r.status } });
        taskOutcome('failed');
      }
    };

    const onClick = (e: Event) => {
      const id = (e.target as Element).closest('button')?.id;
      if (id === 'go') void placeOrder(false);
      else if (id === 'outage') void placeOrder(true);
      else if (id === 'burst') {
        void (async () => {
          $('status').textContent = 'sending 20 orders…';
          for (let i = 0; i < 20; i++) await api('/api/checkout', { method: 'POST', body: '{}' });
          $('status').textContent = 'burst finished';
        })();
      } else if (id === 'boom') {
        setTimeout(() => {
          throw new Error('demo failure');
        }, 0);
      }
    };
    el.addEventListener('click', onClick);

    const show = (path: string) => {
      const done = path.startsWith('/confirmation');
      $('co-form').hidden = done;
      $('co-done').hidden = !done;
      if (!done) {
        // wait for the settings, so the button is not shown in the default and then changed
        void ctx.channel.flagsReady().then(applyFlags);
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
        stopped = true;
        leave();
        removeEventListener('pagehide', leave);
        el.removeEventListener('click', onClick);
        stopFlags();
        stopCart();
        el.innerHTML = '';
      },
    };
  },
};

export default mod;
