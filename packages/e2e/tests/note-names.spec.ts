import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, letItSave, signInAs, test, typeLines } from '../src/fixtures';
import { OWNER } from '../src/personas';

// A note that starts with a heading is named by it, and a plain note is
// renamed on its back (Eric, 2026-12-05). The emulator has no titler
// model (titles fall back to first words there), so that the model is
// never asked for a heading-named note is shown by the specs, not here.

const note = (page: Page) => page.getByRole('textbox', { name: 'New note' });
const notesList = (page: Page) => page.getByRole('list', { name: 'Notes' });
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A note's title in Browse, exactly `text`: not its snippet. */
const titled = (page: Page, text: string) =>
  notesList(page)
    .locator('.title')
    .filter({ hasText: new RegExp(`^${escaped(text)}$`) });

/** Opens Browse and the note titled `title`. */
async function openNote(page: Page, title: string, body: string): Promise<void> {
  await page.goto('/browse');
  await notesList(page)
    .getByRole('link')
    // `has` is read inside each link, so the title is looked for
    // there, not from the list down.
    .filter({ has: page.locator('.title', { hasText: new RegExp(`^${escaped(title)}$`) }) })
    .click();
  // Its text on the page before anything is typed into it (#312).
  await expect(note(page)).toContainText(body);
}

/**
 * Types `words` at the start of the note's heading, after its `# `.
 * Not at its end: on a phone the heading wraps, and End stops at the
 * end of the first row.
 */
async function addToHeading(page: Page, words: string): Promise<void> {
  await note(page).click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type(words);
  await expect(note(page).locator('.cm-line').first()).toContainText(words.trim());
  await letItSave(page);
}

test('a note that starts with a heading is named by it; renamed on its back, it keeps the name until named from its text again', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  // A concept, made as a link to a new name makes one, for the rename
  // refused below (2026-12-05).
  await typeLines(page, ['Fix the [[Kiln repair]]']);
  await letItSave(page);
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await page.goto('/n/c-kiln-repair');
  // Made by a transaction with the server (20 s, as wiki-links waits).
  await expect(note(page)).toHaveAttribute('contenteditable', 'true', { timeout: 20_000 });
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await expect(note(page).getByText('Plant a thought')).toBeVisible();

  // Eight words: a whole heading, where first words would stop at six.
  const heading = 'Software, Creative Work and the Age of AI';
  const text = 'I have been thinking about it.';
  await typeLines(page, [`# ${heading}`, text]);
  await letItSave(page);

  await page.goto('/browse');
  await expect(titled(page, heading)).toHaveCount(1);

  // The heading edited renames the note.
  await openNote(page, heading, text);
  await addToHeading(page, 'Again, ');
  await page.goto('/browse');
  await expect(titled(page, `Again, ${heading}`)).toHaveCount(1);

  // Renamed on the back: Eric's own name, said so.
  await openNote(page, `Again, ${heading}`, text);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const back = page.getByRole('region', { name: 'Back of the note' });
  await expect(back.getByText('Named by its heading.')).toBeVisible();
  const name = back.getByRole('textbox', { name: 'Name', exact: true });
  await expect(name).toHaveValue(`Again, ${heading}`);

  // A concept's name is refused in words: its links would not reach this note.
  await name.fill('kiln repair');
  await back.getByRole('button', { name: 'Save name' }).click();
  await expect(
    back.getByRole('status').filter({ hasText: '“kiln repair” already names a concept' }),
  ).toBeVisible();
  await expect(back.getByText('Named by its heading.')).toBeVisible();

  // An empty name is refused in words.
  await name.fill('');
  await back.getByRole('button', { name: 'Save name' }).click();
  await expect(back.getByRole('status').filter({ hasText: 'A note needs a name' })).toBeVisible();
  await expect(name).toHaveValue(`Again, ${heading}`);

  await name.fill('The AI essay');
  await back.getByRole('button', { name: 'Save name' }).click();
  await expect(back.getByRole('status').filter({ hasText: 'Name saved.' })).toBeVisible();
  await expect(back.getByText('Named by you.')).toBeVisible();
  await expect(back.getByRole('heading', { name: 'The AI essay' })).toBeVisible();
  await letItSave(page);

  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help} (${v.nodes.length})`)).toEqual([]);

  // An edit of the heading leaves Eric's name.
  await page.getByRole('button', { name: 'Front', exact: true }).click();
  await expect(note(page)).toContainText(text);
  await addToHeading(page, 'Once more: ');
  await page.goto('/browse');
  await expect(titled(page, 'The AI essay')).toHaveCount(1);
  await expect(titled(page, `Once more: Again, ${heading}`)).toHaveCount(0);

  // Named from its text again: the heading names it.
  await openNote(page, 'The AI essay', text);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await back.getByRole('button', { name: 'Name it from its text' }).click();
  await expect(back.getByText('Named by its heading.')).toBeVisible();
  await expect(name).toHaveValue(`Once more: Again, ${heading}`);
  await letItSave(page);
  await page.goto('/browse');
  await expect(titled(page, `Once more: Again, ${heading}`)).toHaveCount(1);
  await expect(titled(page, 'The AI essay')).toHaveCount(0);
});
