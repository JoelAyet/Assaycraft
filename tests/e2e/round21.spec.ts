/**
 * 29 November: the sidebar can be collapsed to a strip of icons, which opens over the page when
 * pointed at; and the Esc shown in the search closes it when clicked.
 */
import { test, expect, type Page } from '@playwright/test';
import { openFolderNotebook, trackErrors } from './helpers';

const sidebar = (page: Page) => page.locator('.gc-sidebar');
const width = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!.width;

test('the sidebar collapses to icons, opens over the page when pointed at, and stays as chosen', async ({ page }, info) => {
  test.skip(info.project.name.includes('phone'), 'On a phone the sidebar is a drawer');
  const errors = trackErrors(page);
  await openFolderNotebook(page);
  const pageWidth = await width(page, '.gc-main');

  // Collapsed with its button: a strip of icons, and the page gets the room.
  await page.mouse.move(100, 300);
  await page.getByRole('button', { name: 'Collapse the sidebar' }).click();
  await page.mouse.move(800, 300);
  await expect(sidebar(page)).toHaveClass(/is-rail/);
  await expect.poll(() => width(page, '.gc-sidebar')).toBe(60);
  expect(await width(page, '.gc-main')).toBeGreaterThan(pageWidth + 150);
  await expect(page.locator('.gc-nav-item', { hasText: 'Calendar' }).locator('.gc-nav-label')).toBeHidden();
  await expect(page.locator('.gc-nav-item', { hasText: 'Calendar' }).locator('.gc-nav-icon')).toBeVisible();

  // Pointed at: it opens over the page, which does not move; the mouse gone, it closes again.
  const mainBefore = (await page.locator('.gc-main').boundingBox())!;
  await page.mouse.move(30, 300);
  await expect(sidebar(page)).toHaveClass(/is-peek/);
  await expect.poll(() => width(page, '.gc-sidebar')).toBe(264);
  await expect(page.locator('.gc-nav-item', { hasText: 'Calendar' }).locator('.gc-nav-label')).toBeVisible();
  expect((await page.locator('.gc-main').boundingBox())!.x).toBe(mainBefore.x);
  // Its items work while it is open over the page.
  await page.locator('.gc-nav-item', { hasText: 'Calendar' }).click();
  await expect(page.locator('.gc-page-title').first()).toContainText(/\w/);
  await page.mouse.move(900, 400);
  await expect(sidebar(page)).toHaveClass(/is-rail/);

  // Kept after a reload.
  await page.reload();
  await page.locator('.gc-main').waitFor();
  await page.mouse.move(900, 400);
  await expect(sidebar(page)).toHaveClass(/is-rail/);

  // Reached with the keyboard, it opens too, and closes when the keyboard leaves it.
  await page.locator('.gc-notebook-btn').focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(sidebar(page)).toHaveClass(/is-peek/);
  await page.locator('.gc-main').click({ position: { x: 600, y: 600 } });
  await expect(sidebar(page)).toHaveClass(/is-rail/);

  // The same button keeps it open, as before; and Ctrl/⌘+\ switches between the two.
  await page.mouse.move(30, 300);
  await page.getByRole('button', { name: 'Keep the sidebar open' }).click();
  await page.mouse.move(900, 400);
  await expect(sidebar(page)).not.toHaveClass(/is-collapsed/);
  await expect.poll(() => width(page, '.gc-sidebar')).toBe(264);
  await expect(page.locator('.gc-sidebar-spacer')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(sidebar(page)).toHaveClass(/is-rail/);
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(sidebar(page)).not.toHaveClass(/is-collapsed/);

  // Scrolled down in Projects, collapsing (or leaving peek) returns the rail to the top so top icons stay visible.
  await page.evaluate(() => {
    const tree = document.querySelector('.gc-tree');
    if (tree) {
      const filler = document.createElement('div');
      filler.style.height = '1200px';
      tree.appendChild(filler);
    }
    const scroller = document.querySelector('.gc-sidebar-scroll');
    if (scroller) scroller.scrollTop = 450;
  });
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(sidebar(page)).toHaveClass(/is-rail/);
  await expect.poll(() => page.evaluate(() => document.querySelector('.gc-sidebar-scroll')!.scrollTop)).toBe(0);
  expect((await page.locator('.gc-nav-item', { hasText: 'Home' }).boundingBox())!.y).toBeGreaterThan(0);

  // Rail icons align vertically with the Search and + buttons, and Trash stays visible despite long Projects.
  const railCheck = await page.evaluate(() => {
    const cx = (sel: string) => {
      const r = document.querySelector(sel)!.getBoundingClientRect();
      return r.x + r.width / 2;
    };
    const trash = document.querySelector('.gc-nav-trash .gc-nav-item')!.getBoundingClientRect();
    const foot = document.querySelector('.gc-sidebar-foot')!.getBoundingClientRect();
    return {
      logo: cx('.gc-logo'),
      search: cx('.gc-search-btn svg'),
      plus: cx('.gc-new-btn svg'),
      home: cx('.gc-nav-item svg'),
      trash: cx('.gc-nav-trash .gc-nav-item svg'),
      trashVisible: trash.top > 0 && trash.bottom <= foot.top + 1,
    };
  });
  expect(Math.abs(railCheck.logo - railCheck.plus)).toBeLessThanOrEqual(1);
  expect(Math.abs(railCheck.home - railCheck.plus)).toBeLessThanOrEqual(1);
  expect(Math.abs(railCheck.home - railCheck.search)).toBeLessThanOrEqual(1);
  expect(Math.abs(railCheck.trash - railCheck.plus)).toBeLessThanOrEqual(1);
  expect(railCheck.trashVisible).toBe(true);

  await page.mouse.move(30, 300);
  await expect(sidebar(page)).toHaveClass(/is-peek/);
  await page.evaluate(() => {
    const scroller = document.querySelector('.gc-sidebar-scroll');
    if (scroller) scroller.scrollTop = 450;
  });
  await page.mouse.move(900, 400);
  await expect(sidebar(page)).toHaveClass(/is-rail/);
  await expect.poll(() => page.evaluate(() => document.querySelector('.gc-sidebar-scroll')!.scrollTop)).toBe(0);
  expect((await page.locator('.gc-nav-item', { hasText: 'Home' }).boundingBox())!.y).toBeGreaterThan(0);

  expect(errors).toEqual([]);
});

test('the Esc in the search closes it when clicked', async ({ page }) => {
  const errors = trackErrors(page);
  await openFolderNotebook(page);
  await page.keyboard.press('ControlOrMeta+k');
  const field = page.getByPlaceholder(/Search entries/);
  await expect(field).toBeVisible();
  await field.fill('Example');
  await page.getByRole('button', { name: 'Close search' }).click();
  await expect(field).toHaveCount(0);
  expect(errors).toEqual([]);
});
