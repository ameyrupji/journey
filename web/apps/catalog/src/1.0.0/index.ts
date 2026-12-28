import type { MfeModule, MountContext, Product } from '@maple/mfe-contract';
import { api, productCard, versionTag } from '../common';

const VERSION = '1.0.0';

/** Catalog 1.0.0: the product list and the cart. */
const mod: MfeModule = {
  mount(el: HTMLElement, ctx: MountContext) {
    el.innerHTML = `
      <h1 id="title" data-content="catalog.heading">Fresh from the market</h1>
      <p class="lead">Add a few things, then head to checkout. Everything you do is recorded by Journey, with text and inputs masked.</p>
      <div id="products" class="grid" aria-live="polite"></div>
      ${versionTag('catalog', VERSION)}`;
    const products = el.querySelector('#products') as HTMLElement;
    const title = el.querySelector('#title') as HTMLElement;
    let list: Product[] = [];

    // Dynamic content: the heading is written in Journey (App Management > Dynamic content) and changes while the app runs. Text only, never HTML.
    const applyContent = () => (title.textContent = ctx.channel.content('catalog.heading', 'Fresh from the market'));
    const stopContent = ctx.journey.onContent(applyContent);
    void ctx.channel.contentReady().then(applyContent);

    const load = async () => {
      const t0 = performance.now();
      const r = await api('/api/products');
      if (r.ok) {
        list = r.body as Product[];
        products.innerHTML = list.map(productCard).join('');
      }
      ctx.track({ type: 'metric', name: 'view.render', durationMs: Math.round(performance.now() - t0), attrs: { view: 'catalog', version: VERSION } });
    };

    const add = async (id: string) => {
      // A setting kept in Journey (App Management > App configuration, the active version of the JSON document): how many items a cart holds.
      const max = ctx.channel.config<number>('cart.maxItems', 20);
      if (ctx.cart.items().length >= max) {
        ctx.note(`You can have at most ${max} ${max === 1 ? 'item' : 'items'} in your cart.`);
        ctx.track({ type: 'ui', name: 'cart.limit', attrs: { max } });
        return;
      }
      ctx.note(undefined);
      ctx.cart.add(list.find((x) => x.id === id) ?? { id, name: id, price: 0 });
      ctx.track({ type: 'ui', name: 'cart.add', attrs: { productId: id, cartSize: ctx.cart.items().length } });
      await api('/api/cart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    };
    const onClick = (e: Event) => {
      const b = (e.target as Element).closest<HTMLButtonElement>('button[data-add]');
      if (b) void add(b.dataset.add!);
    };
    el.addEventListener('click', onClick);
    void load();

    return {
      update() {},
      unmount() {
        el.removeEventListener('click', onClick);
        stopContent();
        el.innerHTML = '';
      },
    };
  },
};

export default mod;
