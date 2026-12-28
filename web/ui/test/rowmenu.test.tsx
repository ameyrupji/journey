import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RowMenu } from '../src/components/RowMenu';

const setup = () => {
  const onEdit = vi.fn();
  const onHistory = vi.fn();
  const onDelete = vi.fn();
  const user = userEvent.setup();
  render(
    <div>
      <RowMenu
        label="site-banner"
        items={[
          { id: 'edit', label: 'Edit', onSelect: onEdit },
          { id: 'history', label: 'History', onSelect: onHistory },
          { id: 'delete', label: 'Delete', danger: true, onSelect: onDelete },
        ]}
      />
      <button type="button">elsewhere</button>
    </div>,
  );
  const open = () => user.click(screen.getByRole('button', { name: 'Actions for site-banner' }));
  return { user, open, onEdit, onHistory, onDelete };
};

describe('RowMenu', () => {
  it('is one "⋯" button named for the row, with a closed menu until it is used', () => {
    setup();
    const btn = screen.getByRole('button', { name: 'Actions for site-banner' });
    expect(btn).toHaveAttribute('aria-haspopup', 'menu');
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(btn.querySelector('svg')).not.toBeNull(); // the three dots are an icon, not text
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();
  });

  it('opens a menu of the actions on a click, with focus on the first, and the danger action last and marked', async () => {
    const { open } = setup();
    await open();
    const menu = screen.getByRole('menu', { name: 'site-banner' });
    expect(screen.getByRole('button', { name: 'Actions for site-banner' })).toHaveAttribute('aria-expanded', 'true');
    expect(menu.parentElement).toBe(document.body); // drawn on the page, so a table that scrolls cannot clip it
    const items = screen.getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Edit', 'History', 'Delete']);
    expect(items[0]).toHaveFocus();
    expect(items[2]).toHaveClass('danger');
    expect(items[0]).not.toHaveClass('danger');
  });

  it('runs the action chosen and closes', async () => {
    const { user, open, onEdit, onHistory } = setup();
    await open();
    await user.click(screen.getByRole('menuitem', { name: 'History' }));
    expect(onHistory).toHaveBeenCalledTimes(1);
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('moves with the arrow keys, Home and End, wrapping at both ends, and Enter chooses', async () => {
    const { user, open, onDelete } = setup();
    await open();
    const items = screen.getAllByRole('menuitem');
    await user.keyboard('{ArrowDown}');
    expect(items[1]).toHaveFocus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(items[0]).toHaveFocus(); // wrapped
    await user.keyboard('{ArrowUp}');
    expect(items[2]).toHaveFocus(); // wrapped the other way
    await user.keyboard('{Home}');
    expect(items[0]).toHaveFocus();
    await user.keyboard('{End}{Enter}');
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('opens with the down arrow on the button, and Escape closes it and puts focus back on the button', async () => {
    const { user } = setup();
    screen.getByRole('button', { name: 'Actions for site-banner' }).focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions for site-banner' })).toHaveFocus();
  });

  it('closes on a click elsewhere, on Tab, and when the button is pressed again', async () => {
    const { user, open } = setup();
    await open();
    await user.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await open();
    await user.keyboard('{Tab}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    await open();
    await user.click(screen.getByRole('button', { name: 'Actions for site-banner' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes when the page scrolls, so it never floats away from its row', async () => {
    const { open } = setup();
    await open();
    window.dispatchEvent(new Event('scroll'));
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });
});
