import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { INSTRUCTIONS, type ToolsApi, buildServer, instructionsWith } from './server';
import { ToolError } from './tools';

function fakeTools() {
  return {
    searchNotes: vi.fn(async () => [{ id: 'n1', title: 'Groceries' }]),
    listNotes: vi.fn(async () => []),
    getNote: vi.fn(async () => {
      throw new ToolError('no note n9');
    }),
    createNote: vi.fn(async () => ({ id: 'n2', title: 'Hi' })),
    createConcept: vi.fn(async () => ({ id: 'c-kiln', title: 'Kiln', type: 'project' })),
    updateNote: vi.fn(async () => ({ id: 'n1', updated: [] })),
    listReminders: vi.fn(async () => []),
    createReminder: vi.fn(async () => ({})),
    updateReminder: vi.fn(async () => ({})),
    listConcepts: vi.fn(async () => []),
    getBacklinks: vi.fn(async () => []),
    linkNotes: vi.fn(async () => ({})),
    splitNote: vi.fn(async () => ({})),
    mergeNotes: vi.fn(async () => ({})),
    refile: vi.fn(async () => ({})),
    archiveNote: vi.fn(async () => ({})),
    suggestChanges: vi.fn(async () => ({})),
    listTemplates: vi.fn(async () => []),
    useTemplate: vi.fn(async () => ({})),
    addLines: vi.fn(async () => ({})),
    checkItem: vi.fn(async () => ({})),
    uncheckItem: vi.fn(async () => ({})),
    capture: vi.fn(async () => ({})),
    addAttachment: vi.fn(async () => ({})),
    listReadingQueue: vi.fn(async () => []),
    getAttachmentText: vi.fn(async () => ({})),
    searchAttachments: vi.fn(async () => []),
    getContext: vi.fn(async () => ({ id: 'context', text: '' })),
    getModules: vi.fn(async () => ['projects' as const]),
    createRecipe: vi.fn(async () => ({})),
    importRecipe: vi.fn(async () => ({})),
    getMealPlan: vi.fn(async () => ({})),
    planMeal: vi.fn(async () => ({})),
    logMeal: vi.fn(async () => ({})),
    getPantry: vi.fn(async () => ({})),
    updatePantry: vi.fn(async () => ({})),
    getShoppingList: vi.fn(async () => ({})),
    updateShoppingList: vi.fn(async () => ({})),
    updateIngredient: vi.fn(async () => ({})),
    mergeIngredients: vi.fn(async () => ({})),
    suggestRecipes: vi.fn(async () => []),
    listQueue: vi.fn(async () => []),
    listFeedItems: vi.fn(async () => []),
    getFeedItem: vi.fn(async () => ({})),
    searchFeedItems: vi.fn(async () => []),
    clipFeedItem: vi.fn(async () => ({})),
    finishQueued: vi.fn(async () => ({ id: 'n1', done: true })),
    createHabit: vi.fn(async () => ({})),
    listHabits: vi.fn(async () => []),
    updateHabit: vi.fn(async () => ({})),
    logHabit: vi.fn(async () => ({})),
  } satisfies ToolsApi;
}

async function connect(tools = fakeTools()) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(tools).connect(serverSide);
  const client = new Client({ name: 'spec', version: '1' });
  await client.connect(clientSide);
  return { client, tools };
}

describe('the MCP server', () => {
  it('offers the tools and tells Claude the rules', async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_attachment',
      'add_lines',
      'archive_note',
      'capture',
      'check_item',
      'clip_feed_item',
      'create_concept',
      'create_habit',
      'create_note',
      'create_recipe',
      'create_reminder',
      'finish_queued',
      'get_attachment_text',
      'get_backlinks',
      'get_context',
      'get_feed_item',
      'get_meal_plan',
      'get_note',
      'get_pantry',
      'get_shopping_list',
      'import_recipe',
      'link_notes',
      'list_concepts',
      'list_feed_items',
      'list_habits',
      'list_notes',
      'list_queue',
      'list_reading_queue',
      'list_reminders',
      'list_templates',
      'log_habit',
      'log_meal',
      'merge_ingredients',
      'merge_notes',
      'plan_meal',
      'refile',
      'search_attachments',
      'search_feed_items',
      'search_notes',
      'split_note',
      'suggest_changes',
      'suggest_recipes',
      'uncheck_item',
      'update_habit',
      'update_ingredient',
      'update_note',
      'update_pantry',
      'update_reminder',
      'update_shopping_list',
      'use_template',
    ]);
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS).toMatch(/word for word/);
    // No tool deletes; a note Eric deleted is in Trash (#217).
    expect(INSTRUCTIONS).toMatch(/there is no delete tool\. A note Eric deleted is in Trash/);
  });

  it('tells Claude which modules are on, and what an off one means (#126)', () => {
    expect(instructionsWith('', ['projects', 'kitchen', 'reader', 'podcasts', 'habits'])).toBe(
      `${INSTRUCTIONS}\n\nModules Eric has on: Projects, Kitchen, Reader, Podcasts, Habits.`,
    );
    expect(instructionsWith('', ['projects'])).toMatch(
      /Modules Eric has on: Projects\. Switched off: Kitchen, Reader, Podcasts, Habits\./,
    );
    const off = instructionsWith('Fish on Wednesdays.', []);
    expect(off).toMatch(
      /Modules Eric has on: none\. Switched off: Projects, Kitchen, Reader, Podcasts, Habits\./,
    );
    expect(off).toMatch(/switched off in Settings, Modules\.\n\nContext for Claude/);
  });

  it('gives Claude Eric’s Context for Claude after the rules, when there is any (#113)', async () => {
    expect(instructionsWith('  ')).toBe(INSTRUCTIONS);
    const told = instructionsWith('Fish comes most Wednesdays.\n');
    expect(told.startsWith(INSTRUCTIONS)).toBe(true);
    expect(told).toMatch(
      /Context for Claude, from Eric \(the context note\):\nFish comes most Wednesdays\.$/,
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(fakeTools(), 'Fish comes most Wednesdays.').connect(serverSide);
    const client = new Client({ name: 'spec', version: '1' });
    await client.connect(clientSide);
    expect(client.getInstructions()).toContain('Fish comes most Wednesdays.');
    expect(INSTRUCTIONS).toMatch(/note with id context/);
  });

  it('carries the conventions and procedures a chat without the repo cannot guess', () => {
    // Project page shape and the garden-this procedure (#104).
    expect(INSTRUCTIONS).toMatch(
      /Overview, Working notes, Tasks, Ideas, Open questions, Decisions and Links/,
    );
    expect(INSTRUCTIONS).toMatch(/file nothing without his yes/);
    // Leave this note alone (#229).
    expect(INSTRUCTIONS).toMatch(/get_note marks held is his alone/);
    expect(INSTRUCTIONS).toMatch(/capture once per\s+item/);
    expect(INSTRUCTIONS).toMatch(/timeZone and source/);
    expect(INSTRUCTIONS).toMatch(/what was filed, one line each/);
    // Naming conventions (#105).
    expect(INSTRUCTIONS).toMatch(/c-<slug>, e\.g\. c-mossgoblin/);
    expect(INSTRUCTIONS).toMatch(
      /by hand .* with '✳' and your name, e.g. '✳ Claude:'.*; capture adds the mark to its summary/,
    );
    expect(INSTRUCTIONS).toMatch(/titleSource .* words .* llm .* user/);
    expect(INSTRUCTIONS).toMatch(/Right Now, the reminders screen/);
    // Lists, attachments and concepts (#106).
    expect(INSTRUCTIONS).toMatch(
      /add_lines, check_item and uncheck_item rather than rewriting it with update_note/,
    );
    expect(INSTRUCTIONS).toMatch(/search_attachments and get_attachment_text/);
    expect(INSTRUCTIONS).toMatch(/list_reading_queue .* add_attachment/);
    expect(INSTRUCTIONS).toMatch(/create_concept makes a new person, project or other concept/);
    // Document modes (#231): a note's takes governs how new material goes in.
    expect(INSTRUCTIONS).toMatch(/A note's takes, when get_note shows one, governs how new/);
    expect(INSTRUCTIONS).toMatch(/Read it with get_note before adding to a note/);
    // Loose notes (#107).
    expect(INSTRUCTIONS).toMatch(/linked to no project.*list_notes or search_notes/);
  });

  it('carries the meal-planning conversation, naming only tools it has (#115)', async () => {
    const passage = INSTRUCTIONS.split('\n').find((line) =>
      line.startsWith('When Eric says it is time for meal planning'),
    );
    expect(passage).toBeDefined();
    // Sent to every client: kept short.
    expect(passage!.split(/\s+/).length).toBeLessThanOrEqual(220);
    const { client } = await connect();
    const registered = new Set((await client.listTools()).tools.map((t) => t.name));
    const named = [...new Set(passage!.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])];
    expect(named).toEqual(
      expect.arrayContaining(['get_meal_plan', 'plan_meal', 'get_pantry', 'get_note']),
    );
    expect(named.filter((name) => !registered.has(name))).toEqual([]);
    expect(passage).toMatch(/save it at once with plan_meal/);
    // His own entry in a slot is his: not planned over unasked.
    expect(passage).toMatch(/leaving a slot he has already filled unless he asks/);
    expect(passage).toMatch(/add nothing to it unless he asks/);
    expect(passage).toMatch(/never say ids or links/);
    // A slot can hold his own words, not only a recipe (#115, 2026-11-17).
    const planMeal = (await client.listTools()).tools.find((t) => t.name === 'plan_meal');
    expect(planMeal?.description).toMatch(/free text for a meal that is no recipe/);
  });

  it('says a side is added with plan_meal add, and that slot replaces (#389)', async () => {
    const passage = INSTRUCTIONS.split('\n').find((line) =>
      line.startsWith('The meal plan (Kitchen)'),
    )!;
    expect(passage).toMatch(/To add a side, bread or dessert to a planned meal, use plan_meal add/);
    expect(passage).toMatch(/plan_meal slot replaces the whole slot, so never use it to add/);
    expect(passage).toMatch(/log_meal recipe/);
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    const planMeal = tools.find((t) => t.name === 'plan_meal')!;
    expect(Object.keys(planMeal.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['slot', 'add', 'remove']),
    );
    // None of the three is required: the tool takes exactly one.
    expect(planMeal.inputSchema.required ?? []).toEqual(['date']);
    expect(planMeal.description).toMatch(/give exactly one/);
    expect(planMeal.description).toMatch(/replaced: what it held/);
    const logMeal = tools.find((t) => t.name === 'log_meal')!;
    expect(Object.keys(logMeal.inputSchema.properties ?? {})).toContain('recipe');
    expect(logMeal.inputSchema.required).not.toContain('recipe');
  });

  it('carries the Habits passage, naming only tools it has, and says what nudges do (#324)', async () => {
    const passage = INSTRUCTIONS.split('\n').find((line) => line.startsWith('Habits (a module)'));
    expect(passage).toBeDefined();
    const { client } = await connect();
    const registered = new Set((await client.listTools()).tools.map((t) => t.name));
    const named = [...new Set(passage!.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])];
    expect(named).toEqual(
      expect.arrayContaining(['create_habit', 'list_habits', 'update_habit', 'log_habit']),
    );
    expect(named.filter((name) => !registered.has(name))).toEqual([]);
    expect(passage).toMatch(/named in his own words/);
    expect(passage).toMatch(/nudge is one push at its time, never a second/);
    // Eric's decisions of 2026-11-22: weekly and monthly on the period's
    // last day, a time in the quiet hours before midnight as they begin,
    // and the day in the zone of the device he last used.
    expect(passage).toMatch(/on the last day of its week or month/);
    expect(passage).not.toMatch(/not nudged yet/);
    expect(passage).toMatch(/sent as they begin \(22:30 at 22:00\)/);
    expect(passage).not.toMatch(/not sent yet/);
    expect(passage).toMatch(/in the zone of the device Eric last used the app on/);
    expect(passage).not.toMatch(/zone it was made or last timed in/);
    const tools = (await client.listTools()).tools;
    // Answers (step 6, 2026-11-22): the four kinds, sealed, his words kept.
    expect(tools.find((t) => t.name === 'create_habit')?.description).toMatch(
      /answer is done unless asked: choice with choices/,
    );
    expect(passage).toMatch(/use_template from its template, then log_habit with its noteId/);
    expect(passage).toMatch(/keep them as they are, and leave one marked answerSealed/);
    expect(tools.find((t) => t.name === 'log_habit')?.description).toMatch(
      /sealed before it is stored/,
    );
    // Noticed (step 8, 2026-12-02): the line may be passed on, never made up.
    expect(passage).toMatch(/When log_habit gives noticed/);
    expect(passage).toMatch(/never make one up when there is none/);
    expect(tools.find((t) => t.name === 'log_habit')?.description).toMatch(
      /noticed \(moment, count, unit, line\)/,
    );
    for (const name of ['create_habit', 'update_habit'])
      expect(tools.find((t) => t.name === name)?.description).not.toMatch(/not sent yet/);
    for (const name of ['create_habit', 'list_habits', 'update_habit', 'log_habit'])
      expect(tools.find((t) => t.name === name)?.description).toMatch(
        /zone of the device (Eric|he) last used the app on/,
      );
    for (const name of ['create_habit', 'update_habit'])
      expect(tools.find((t) => t.name === name)?.description).toMatch(
        /last day of its week or month/,
      );
    for (const name of ['create_habit', 'list_habits', 'update_habit', 'log_habit'])
      expect(tools.find((t) => t.name === name)?.description).toMatch(/Habits only\.$/);
  });

  it('asks get_context for today’s habits, and passes log_habit its day (#324)', async () => {
    const { client, tools } = await connect();
    await client.callTool({ name: 'get_context', arguments: {} });
    expect(tools.getContext).toHaveBeenCalledWith({ habits: true });
    await client.callTool({
      name: 'log_habit',
      arguments: { habit: 'Metamucil', state: 'skipped', date: '2026-11-20' },
    });
    expect(tools.logHabit).toHaveBeenCalledWith({
      habit: 'Metamucil',
      state: 'skipped',
      date: '2026-11-20',
    });
    // timeZone is optional since 2026-11-22: the module's zone (the
    // device's) is used, and the tool refuses only when it has none.
    await client.callTool({
      name: 'create_habit',
      arguments: { name: 'Drink metamucil for fiber' },
    });
    expect(tools.createHabit).toHaveBeenCalledWith({ name: 'Drink metamucil for fiber' });
  });

  it('passes validated arguments to the tools and returns their result as JSON', async () => {
    const { client, tools } = await connect();
    const result = await client.callTool({ name: 'search_notes', arguments: { query: 'milk' } });
    expect(tools.searchNotes).toHaveBeenCalledWith({ query: 'milk' });
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([
      { id: 'n1', title: 'Groceries' },
    ]);
  });

  it('passes update_note its dismissImport, and says a set title is changed only when asked (2026-11-15)', async () => {
    const { client, tools } = await connect();
    await client.callTool({ name: 'update_note', arguments: { id: 'r1', dismissImport: true } });
    expect(tools.updateNote).toHaveBeenCalledWith({ id: 'r1', dismissImport: true });
    expect(INSTRUCTIONS).toMatch(/update_note dismissImport clears a failed import/);
    expect(INSTRUCTIONS).toMatch(/A title Eric set is his words: change it only when he asks/);
  });

  it('returns a tool error to Claude instead of failing the call', async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: 'get_note', arguments: { id: 'n9' } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toBe('no note n9');
  });

  it('refuses arguments that break the schema before any tool runs', async () => {
    const { client, tools } = await connect();
    const result = await client.callTool({ name: 'search_notes', arguments: { query: '' } });
    expect(result.isError).toBe(true);
    expect(tools.searchNotes).not.toHaveBeenCalled();
  });
});
