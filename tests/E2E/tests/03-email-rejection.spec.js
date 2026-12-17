/**
 * Zero Spam — email rejection rules (HP-7, HP-8, HP-9, HP-10).
 *
 * Verified live with Playwright MCP against ZS 1.8.0 / GF 2.9.25.1:
 *   - Settings URL:  /wp-admin/admin.php?page=gf_settings&subview=gf-zero-spam
 *   - Feature toggle input: input#_gform_setting_gf_zero_spam_email_rejection_enabled
 *   - Feature toggle label: label[for="_gform_setting_gf_zero_spam_email_rejection_enabled"]
 *   - Rules section panel:   div#gform_setting_gf_zero_spam_email_rules
 *     (rendered with inline style="display:none" while feature is off; visible
 *     once the toggle is saved as on)
 *   - Save button:    #gform-settings-save
 *   - Success notice: .alert.gforms_note_success ("Settings updated.")
 *
 * The rules array is stored as a PHP array under the key
 * `gf_zero_spam_email_rules` inside the addon settings option
 * (gravityformsaddon_gf-zero-spam_settings). Each rule is
 * { type: domain|email|wildcard|regex, value: string,
 *   action: block|flag|log, enabled: bool }.
 */

const { test, expect } = require('@wordpress/e2e-test-utils-playwright');
const helpers = require('../helpers');

// Email rejection state is GLOBAL to the addon. Two workers running these
// tests in parallel would clobber each other's read/modify/write of the
// gravityformsaddon_gf-zero-spam_settings option.
test.describe.configure({ mode: 'serial' });

const SETTINGS_URL = '/wp-admin/admin.php?page=gf_settings&subview=gf-zero-spam';
const FEATURE_TOGGLE_INPUT = '#_gform_setting_gf_zero_spam_email_rejection_enabled';
const FEATURE_TOGGLE_LABEL = `label[for="_gform_setting_gf_zero_spam_email_rejection_enabled"]`;
const RULES_PANEL = '#gform_setting_gf_zero_spam_email_rules';
const SAVE_BUTTON = '#gform-settings-save';
const SUCCESS_NOTICE = '.alert.gforms_note_success';

const FIELD_PANEL = 'li.email_rejection_setting';
const FIELD_DISABLED_NOTICE = `${FIELD_PANEL} [data-role="feature-disabled"]`;

/**
 * Open the Advanced tab of the form's email field (field ID 2) in the editor.
 * The editor keys field containers by field ID alone, not form ID.
 */
async function openEmailFieldAdvanced(page, formId) {
    await page.goto(`/wp-admin/admin.php?page=gf_edit_forms&id=${formId}`);
    await page.locator('#field_2').click();
    await page.getByRole('tab', { name: 'Advanced' }).click();
    await expect(page.locator(FIELD_PANEL)).toBeVisible();
}

/**
 * Add a rule through the per-field rule builder's add row.
 * The builder renders its rule table only once the field toggle is on.
 */
async function addFieldRule(page, { type, value, action }) {
    const toggle = page.locator('[data-role="field-enabled"]');

    if (!(await toggle.isChecked())) {
        await page.locator('label[for="gf-zs-field-enabled"]').click();
    }

    const addRow = page.locator(`${FIELD_PANEL} .gf-zero-spam-add-row`);

    await addRow.locator('.gf-zero-spam-type-select').selectOption(type);
    await addRow.locator('[data-role="new-value"]').fill(value);
    await addRow.locator('.gf-zero-spam-action-select').selectOption(action);
    await addRow.locator('[data-action="add"]').click();
}

async function saveForm(page) {
    await page.locator('#ajax-save-form-menu-bar').click();
    await expect(page.locator('#please_wait_container')).toBeHidden();
}

async function fillAndSubmit(page, formId, { input_1, input_2 }) {
    await page.locator(`#gform_${formId} input[name="input_1"]`).fill(input_1);
    await page.locator(`#gform_${formId} input[name="input_2"]`).fill(input_2);
    await page.locator(`#gform_submit_button_${formId}`).click();
}

test.describe('Zero Spam — email rejection rules', () => {
    let formId;
    let pageId;
    let pageUrl;
    let testId;

    test.beforeEach(async ({ request }) => {
        // The 'simple' template's "Email" field is type=text, so GF's
        // gform_email_field_rejectable_values filter (the block-rule hook)
        // never fires against it. Use a custom form with a real email field.
        //
        // Calling api.setup() directly because fixtures.create() doesn't
        // forward `skip_view` — without it, the /create endpoint tries to
        // build a GravityView and fails on a GF-only install.
        testId = helpers.generateTestId();
        const data = await helpers.api.setup({
            test_id: testId,
            form: {
                title: 'A Simple Form',
                fields: [
                    {
                        id: 1,
                        type: 'text',
                        label: 'First Name',
                        isRequired: true,
                    },
                    {
                        id: 2,
                        type: 'email',
                        label: 'Email',
                        isRequired: true,
                    },
                ],
            },
            entries: [],
            skip_view: true,
        });

        if (data.error) {
            throw new Error(`Form creation failed: ${data.error}`);
        }

        formId = data.form_id;

        await helpers.setFormZeroSpam(request, formId, true);

        const created = await helpers.createPage(request, {
            title: `ZS Email Rejection ${testId}`,
            content: `[gravityform id="${formId}" title="false" description="false" ajax="false"]`,
            slug: `zs-email-${testId}`,
        });
        pageId = created.page_id;
        pageUrl = created.permalink;
    });

    test.afterEach(async ({ request }) => {
        await helpers.cleanup(testId);
        // Filter falsy ids: if beforeEach throws before pageId is assigned,
        // we don't want to send [undefined] to the cleanup endpoint.
        const pageIds = [pageId].filter(Boolean);
        if (pageIds.length) {
            await helpers.cleanupPages(request, pageIds);
        }

        // Clear email-rejection-specific state. Leaves gf_zero_spam_blocking
        // and other unrelated keys alone so HP-6 in another file isn't
        // poisoned by cross-file cleanup.
        await helpers.setEmailRules(request, {
            enabled: false,
            rules: [],
            message: '',
        });
    });

    test('HP-7: enabling the feature reveals the rule builder and persists across reload', async ({
        page,
        request,
    }) => {
        // Pre-condition: feature off.
        await helpers.setEmailRules(request, { enabled: false, rules: [] });

        await page.goto(SETTINGS_URL);

        await expect(page.locator(FEATURE_TOGGLE_INPUT)).not.toBeChecked();
        await expect(
            page.locator(RULES_PANEL),
            'rules panel is hidden while feature is off'
        ).toBeHidden();

        await page.locator(FEATURE_TOGGLE_LABEL).click();
        await expect(page.locator(FEATURE_TOGGLE_INPUT)).toBeChecked();

        await page.locator(SAVE_BUTTON).click();
        await expect(page.locator(SUCCESS_NOTICE)).toContainText('Settings updated.');

        // After save the page re-renders. The rules section should now be visible
        // and the toggle should still be on.
        await expect(page.locator(FEATURE_TOGGLE_INPUT)).toBeChecked();
        await expect(page.locator(RULES_PANEL)).toBeVisible();
        await expect(
            page.getByRole('button', { name: 'Add Rule' })
        ).toBeVisible();
    });

    test('HP-8: a block rule rejects a matching submission inline with the custom message', async ({
        page,
        request,
    }) => {
        const customMessage = `Email rejected by E2E ${testId}`;

        await helpers.setEmailRules(request, {
            enabled: true,
            message: customMessage,
            rules: [
                {
                    type: 'email',
                    value: 'spammer@example.test',
                    action: 'block',
                    enabled: true,
                },
            ],
        });

        await page.goto(pageUrl);
        await page
            .locator(`#gform_${formId} input[name="input_1"]`)
            .fill('Mallory');
        await page
            .locator(`#gform_${formId} input[name="input_2"]`)
            .fill('spammer@example.test');
        await page.locator(`#gform_submit_button_${formId}`).click();

        // Validation error container renders at the top of the form on reload.
        await expect(
            page.locator(`#gform_${formId}_validation_container`)
        ).toBeVisible();

        // The custom message renders inline as a field-level validation message.
        await expect(
            page.locator(`#gform_${formId}`).getByText(customMessage)
        ).toBeVisible();

        // No entry is created — block rejects pre-validation.
        const entries = await helpers.getEntries(request, formId);
        const ours = entries.filter(
            (entry) => entry['2'] === 'spammer@example.test'
        );
        expect(ours, 'block rule must prevent entry creation').toHaveLength(0);
    });

    test('HP-9: a flag rule marks a matching submission as spam', async ({
        page,
        request,
    }) => {
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [
                {
                    // Domain rules match by bare hostname (no leading @).
                    // match_domain() compares the post-@ portion of the
                    // submitted address to the rule's value verbatim.
                    type: 'domain',
                    value: 'badmail.test',
                    action: 'flag',
                    enabled: true,
                },
            ],
        });

        await page.goto(pageUrl);

        // Real-user submission. GF's pre-submission filter (registered by ZS)
        // injects a valid token, so we exercise the flag path, not the
        // missing-token spam path.
        await fillAndSubmit(page, formId, {
            input_1: 'Mallory',
            input_2: `mallory+${testId}@badmail.test`,
        });

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const spam = await helpers.getEntries(request, formId, 'spam');
        const flagged = spam.filter(
            (entry) => entry['2'] === `mallory+${testId}@badmail.test`
        );
        expect(flagged, 'flag rule must mark the submission as spam').toHaveLength(1);

        const active = await helpers.getEntries(request, formId, 'active');
        const leaked = active.filter(
            (entry) => entry['2'] === `mallory+${testId}@badmail.test`
        );
        expect(leaked, 'flag rule entry must not be active').toHaveLength(0);
    });

    test('HP-10: a log rule attaches an entry note without flagging the submission', async ({
        page,
        request,
    }) => {
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [
                {
                    type: 'wildcard',
                    value: '*+log@*',
                    action: 'log',
                    enabled: true,
                },
            ],
        });

        await page.goto(pageUrl);

        await fillAndSubmit(page, formId, {
            input_1: 'Logger',
            input_2: `logger+log@gravitykit.test`,
        });

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const active = await helpers.getEntries(request, formId, 'active');
        const ours = active.filter(
            (entry) => entry['2'] === `logger+log@gravitykit.test`
        );
        expect(ours, 'log rule must NOT change entry status').toHaveLength(1);

        const notes = await helpers.getEntryNotes(request, ours[0].id);
        // Assert structured fields rather than free-text wording. The plugin
        // tags log notes with note_type='gf-zero-spam' and sub_type='info'
        // (flag rules use sub_type='warning'). The note body should mention
        // the rule's value so we know we're looking at the right match, but
        // we keep that check tolerant — wording is not stable.
        const logNotes = notes.filter(
            (note) => note.note_type === 'gf-zero-spam' && note.sub_type === 'info'
        );
        expect(logNotes.length, 'log rule must add an info-typed Zero Spam note').toBeGreaterThan(0);
        expect(logNotes[0].value).toContain('*+log@*');
    });

    test('HP-11: field rules are inert while the feature is off, and the editor says so', async ({
        page,
        request,
    }) => {
        // The per-field builder renders whether or not the feature is on, so
        // without the warning its rules look active and silently do nothing.
        await helpers.setEmailRules(request, { enabled: false, rules: [] });

        await openEmailFieldAdvanced(page, formId);

        const notice = page.locator(FIELD_DISABLED_NOTICE);

        await expect(notice, 'field editor must warn while the feature is off').toBeVisible();
        await expect(notice).toContainText('will not run');
        await expect(notice.locator('a')).toHaveAttribute(
            'href',
            /subview=gf-zero-spam/
        );

        // Configure a real field rule through the editor and save it, so the
        // rest of the test proves enforcement rather than an empty ruleset.
        await addFieldRule(page, {
            type: 'domain',
            value: 'inert.test',
            action: 'block',
        });
        await saveForm(page);

        await openEmailFieldAdvanced(page, formId);
        await expect(
            page.locator(`${FIELD_PANEL} tr[data-rule-id]`),
            'the field rule must persist across a save and reload'
        ).toHaveCount(1);

        // Feature still off: the saved rule must not stop the submission.
        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Inert',
            input_2: `inert+${testId}@inert.test`,
        });
        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`),
            'field rules must not run while the feature is off'
        ).toContainText('Thanks for contacting us!');

        // Turn the feature on: the same rule now blocks, and the warning is gone.
        await helpers.setEmailRules(request, { enabled: true, rules: [] });

        await openEmailFieldAdvanced(page, formId);
        await expect(
            page.locator(FIELD_DISABLED_NOTICE),
            'no warning once the feature is on'
        ).toHaveCount(0);

        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Inert',
            input_2: `inert+${testId}@inert.test`,
        });
        await expect(
            page.locator(`#gform_${formId}_validation_container`),
            'the same field rule must block once the feature is on'
        ).toBeVisible();
    });

    test('HP-12: regex rules survive the settings save path verbatim', async ({
        page,
        request,
    }) => {
        // Must go through the real UI: the E2E helper writes the option directly,
        // so it exercises neither normalizeValue() nor sanitize_rule(), the two
        // places that were corrupting patterns.
        await helpers.setEmailRules(request, { enabled: true, rules: [] });

        // A leading "." was stripped as stray punctuation; "<" was stripped as
        // markup by sanitize_text_field(), breaking lookbehinds.
        const patterns = ['.+@leadingdot\\.test', '(?<=@)lookbehind\\.test'];

        await page.goto(SETTINGS_URL);

        for (const pattern of patterns) {
            const addRow = page.locator(
                '#gf-zero-spam-rule-builder .gf-zero-spam-add-row'
            );

            await addRow.locator('.gf-zero-spam-type-select').selectOption('regex');
            await addRow.locator('[data-role="new-value"]').fill(pattern);
            await addRow.locator('.gf-zero-spam-action-select').selectOption('block');
            await addRow.locator('[data-action="add"]').click();
        }

        await page.locator(SAVE_BUTTON).click();
        await expect(page.locator(SUCCESS_NOTICE)).toContainText('Settings updated.');

        const stored = await helpers.getEmailRules(request);
        const storedValues = stored.rules.map((rule) => rule.value);

        expect(
            storedValues,
            'regex patterns must round-trip through the save path verbatim'
        ).toEqual(patterns);

        // The customer's pattern, end to end.
        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Regex',
            input_2: 'bob@leadingdot.test',
        });
        await expect(
            page.locator(`#gform_${formId}_validation_container`),
            'a pattern starting with "." must block after saving'
        ).toBeVisible();
    });

    test('HP-13: regex rules match case-sensitively', async ({
        page,
        request,
    }) => {
        // Lowercasing rule values turned "\D" (non-digit) into "\d" (digit),
        // inverting the rule and blocking legitimate submissions.
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [
                {
                    type: 'regex',
                    value: '^\\D.*@caseclass\\.test$',
                    action: 'block',
                    enabled: true,
                },
            ],
        });

        // Starts with a letter — \D matches, so this is blocked.
        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Regex',
            input_2: 'abc@caseclass.test',
        });
        await expect(
            page.locator(`#gform_${formId}_validation_container`),
            '\\D must match a non-digit first character'
        ).toBeVisible();

        // Starts with a digit — \D does not match, so this goes through.
        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Regex',
            input_2: `1abc+${testId}@caseclass.test`,
        });
        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`),
            '\\D must not match a digit first character'
        ).toContainText('Thanks for contacting us!');
    });

    test('HP-14: a custom validation message cannot inject scripts into the form', async ({
        page,
        request,
    }) => {
        await helpers.setEmailRules(request, {
            enabled: true,
            message: '<img src=x onerror="window.__zsXss=1">Rejected <strong>here</strong>',
            rules: [
                {
                    type: 'domain',
                    value: 'xsscheck.test',
                    action: 'block',
                    enabled: true,
                },
            ],
        });

        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Mallory',
            input_2: 'mallory@xsscheck.test',
        });

        await expect(
            page.locator(`#gform_${formId}_validation_container`)
        ).toBeVisible();

        await expect(
            page.locator(`#gform_${formId} [onerror]`),
            'event handlers must be stripped from the validation message'
        ).toHaveCount(0);
        expect(
            await page.evaluate(() => window.__zsXss),
            'the payload must not execute'
        ).toBeUndefined();

        // Safe formatting still survives, so the message stays useful.
        await expect(
            page.locator(`#gform_${formId} strong`).filter({ hasText: 'here' })
        ).toBeVisible();
    });

    test('HP-15: a per-field validation message cannot inject scripts into the form', async ({
        page,
        request,
    }) => {
        // The per-field message is the branch that shipped the vulnerability: it
        // lives in a custom field property Gravity Forms does not sanitize on save.
        await helpers.setEmailRules(request, { enabled: true, rules: [] });

        await openEmailFieldAdvanced(page, formId);
        await addFieldRule(page, {
            type: 'domain',
            value: 'fieldxss.test',
            action: 'block',
        });
        await page
            .locator('[data-role="field-message"]')
            .fill('<img src=x onerror="window.__zsFieldXss=1">Nope <strong>bold</strong>');
        await saveForm(page);

        await page.goto(pageUrl);
        await fillAndSubmit(page, formId, {
            input_1: 'Mallory',
            input_2: 'mallory@fieldxss.test',
        });

        await expect(
            page.locator(`#gform_${formId}_validation_container`),
            'the field rule must block so the message actually renders'
        ).toBeVisible();
        await expect(
            page.locator(`#gform_${formId} [onerror]`),
            'event handlers must be stripped from the field message'
        ).toHaveCount(0);
        expect(
            await page.evaluate(() => window.__zsFieldXss),
            'the payload must not execute'
        ).toBeUndefined();
        await expect(
            page.locator(`#gform_${formId} strong`).filter({ hasText: 'bold' })
        ).toBeVisible();
    });
});

test.describe('Zero Spam — email rules inside a Repeater', () => {
    let formId;
    let pageId;
    let pageUrl;
    let testId;

    let extraPageIds;

    // Field 2 is a top-level Email field; field 5 is an Email field in the
    // Repeater (field 4). The first Repeater row renders as input_5[0].
    const ROW_EMAIL_INPUT = 'input[name="input_5[0]"]';

    // Every row of the Repeater's Email field, in the order the rows show.
    const ROW_EMAIL_INPUTS = 'input[name^="input_5["]';

    // Field 6 shows field 4 only when "yes" is picked.
    const SHOW_REPEATER_RADIO = {
        id: 6,
        type: 'radio',
        label: 'Add a team?',
        choices: [
            { text: 'Yes', value: 'yes' },
            { text: 'No', value: 'no' },
        ],
    };
    const SHOW_WHEN_YES = {
        actionType: 'show',
        logicType: 'all',
        rules: [{ fieldId: '6', operator: 'is', value: 'yes' }],
    };

    /**
     * Notes added by Zero Spam with the given sub_type ('warning' for flag
     * rules, 'info' for log rules).
     */
    async function getZeroSpamNotes(request, entryId, subType) {
        const notes = await helpers.getEntryNotes(request, entryId);

        return notes.filter(
            (note) => note.note_type === 'gf-zero-spam' && note.sub_type === subType
        );
    }

    function findEntry(entries, email) {
        return entries.filter((entry) => JSON.stringify(entry).includes(email));
    }

    /**
     * Fill the Repeater's Email field in each row, adding rows as needed.
     */
    async function fillRepeaterRows(page, emails) {
        const inputs = page.locator(`#gform_${formId} ${ROW_EMAIL_INPUTS}`);

        for (const [index, email] of emails.entries()) {
            if (index > 0) {
                await page
                    .locator(`#gform_${formId} .gfield_repeater_id_4 .add_repeater_item`)
                    .last()
                    .click();
                await expect(inputs).toHaveCount(index + 1);
            }

            await inputs.nth(index).fill(email);
        }
    }

    test.beforeEach(async ({ request }) => {
        extraPageIds = [];
        testId = helpers.generateTestId();
        const data = await helpers.api.setup({
            test_id: testId,
            form: {
                title: 'A Repeater Form',
                fields: [{ id: 2, type: 'email', label: 'Email' }],
            },
            entries: [],
            skip_view: true,
        });

        if (data.error) {
            throw new Error(`Form creation failed: ${data.error}`);
        }

        formId = data.form_id;

        await helpers.setFormFields(request, formId, [
            { id: 2, type: 'email', label: 'Email' },
            {
                id: 4,
                type: 'repeater',
                label: 'Team',
                fields: [{ id: 5, type: 'email', label: 'Owner email' }],
            },
        ]);
        await helpers.setFormZeroSpam(request, formId, true);

        const created = await helpers.createPage(request, {
            title: `ZS Repeater Email ${testId}`,
            content: `[gravityform id="${formId}" title="false" description="false" ajax="false"]`,
            slug: `zs-repeater-email-${testId}`,
        });
        pageId = created.page_id;
        pageUrl = created.permalink;
    });

    test.afterEach(async ({ request }) => {
        await helpers.cleanup(testId);
        const pageIds = [pageId, ...extraPageIds].filter(Boolean);
        if (pageIds.length) {
            await helpers.cleanupPages(request, pageIds);
        }

        await helpers.setEmailRules(request, {
            enabled: false,
            rules: [],
            message: '',
        });
    });

    test('a flag rule marks a submission as spam when a Repeater row matches', async ({
        page,
        request,
    }) => {
        const rowEmail = `row+${testId}@flagged.test`;

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`).fill(rowEmail);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const flagged = findEntry(await helpers.getEntries(request, formId, 'spam'), rowEmail);
        expect(flagged, 'a flagged Repeater row must mark the entry as spam').toHaveLength(1);

        const notes = await getZeroSpamNotes(request, flagged[0].id, 'warning');
        expect(notes.map((note) => note.value)).toContainEqual(
            expect.stringContaining(`"${rowEmail}" on field #5 in row 1 of Repeater field #4.`)
        );
    });

    test('a log rule notes both a top-level and a Repeater row match', async ({
        page,
        request,
    }) => {
        const topEmail = `top+${testId}@logged.test`;
        const rowEmail = `row+${testId}@logged.test`;

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'logged.test', action: 'log', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} input[name="input_2"]`).fill(topEmail);
        await page.locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`).fill(rowEmail);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const active = findEntry(await helpers.getEntries(request, formId, 'active'), rowEmail);
        expect(active, 'a log rule must not change the entry status').toHaveLength(1);

        const notes = (await getZeroSpamNotes(request, active[0].id, 'info')).map(
            (note) => note.value
        );
        expect(notes).toContainEqual(expect.stringContaining(`"${topEmail}" on field #2.`));
        expect(notes).toContainEqual(
            expect.stringContaining(`"${rowEmail}" on field #5 in row 1 of Repeater field #4.`)
        );
    });
    test('a log match in row 1 and a flag match in row 2 each get a note naming their row', async ({
        page,
        request,
    }) => {
        const loggedEmail = `first+${testId}@logged.test`;
        const flaggedEmail = `second+${testId}@flagged.test`;

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [
                { type: 'domain', value: 'logged.test', action: 'log', enabled: true },
                { type: 'domain', value: 'flagged.test', action: 'flag', enabled: true },
            ],
        });

        await page.goto(pageUrl);
        await fillRepeaterRows(page, [loggedEmail, flaggedEmail]);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const flagged = findEntry(await helpers.getEntries(request, formId, 'spam'), flaggedEmail);
        expect(flagged, 'a flag match in row 2 must mark the entry as spam').toHaveLength(1);

        const warnings = (await getZeroSpamNotes(request, flagged[0].id, 'warning')).map(
            (note) => note.value
        );
        expect(warnings).toEqual([
            expect.stringContaining(`"${flaggedEmail}" on field #5 in row 2 of Repeater field #4.`),
        ]);

        const infos = (await getZeroSpamNotes(request, flagged[0].id, 'info')).map(
            (note) => note.value
        );
        expect(infos).toEqual([
            expect.stringContaining(`"${loggedEmail}" on field #5 in row 1 of Repeater field #4.`),
        ]);
    });

    test('a note names every Repeater level for a nested Repeater', async ({
        page,
        request,
    }) => {
        const rowEmail = `nested+${testId}@flagged.test`;

        await helpers.setFormFields(request, formId, [
            { id: 2, type: 'email', label: 'Email' },
            {
                id: 4,
                type: 'repeater',
                label: 'Teams',
                fields: [
                    {
                        id: 8,
                        type: 'repeater',
                        label: 'Members',
                        fields: [{ id: 9, type: 'email', label: 'Member email' }],
                    },
                ],
            },
        ]);
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} input[name="input_9[0][0]"]`).fill(rowEmail);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const flagged = findEntry(await helpers.getEntries(request, formId, 'spam'), rowEmail);
        expect(flagged, 'a flagged nested Repeater row must mark the entry as spam').toHaveLength(1);

        const notes = await getZeroSpamNotes(request, flagged[0].id, 'warning');
        expect(notes.map((note) => note.value)).toContainEqual(
            expect.stringContaining(
                `"${rowEmail}" on field #9 in row 1 of Repeater field #8 in row 1 of Repeater field #4.`
            )
        );
    });

    test('a flag rule marks a Repeater row as spam when the form submits with AJAX', async ({
        page,
        request,
    }) => {
        const rowEmail = `ajax+${testId}@flagged.test`;

        const ajaxPage = await helpers.createPage(request, {
            title: `ZS Repeater Email AJAX ${testId}`,
            content: `[gravityform id="${formId}" title="false" description="false" ajax="true"]`,
            slug: `zs-repeater-email-ajax-${testId}`,
        });
        extraPageIds.push(ajaxPage.page_id);

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(ajaxPage.permalink);
        await page.locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`).fill(rowEmail);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const flagged = findEntry(await helpers.getEntries(request, formId, 'spam'), rowEmail);
        expect(flagged, 'a flagged Repeater row must mark an AJAX entry as spam').toHaveLength(1);

        const notes = await getZeroSpamNotes(request, flagged[0].id, 'warning');
        expect(notes.map((note) => note.value)).toContainEqual(
            expect.stringContaining(`"${rowEmail}" on field #5 in row 1 of Repeater field #4.`)
        );
    });

    test('a Repeater hidden by conditional logic is not checked', async ({ page, request }) => {
        // With animation on, hiding a Repeater leaves its rows filled and enabled,
        // so they are posted. Gravity Forms then saves none of them.
        await helpers.setFormFields(
            request,
            formId,
            [
                SHOW_REPEATER_RADIO,
                { id: 2, type: 'email', label: 'Email' },
                {
                    id: 4,
                    type: 'repeater',
                    label: 'Team',
                    conditionalLogic: SHOW_WHEN_YES,
                    fields: [{ id: 5, type: 'email', label: 'Owner email' }],
                },
            ],
            { enableAnimation: true }
        );
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} input[name="input_6"][value="yes"]`).check();
        await page
            .locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`)
            .fill(`hidden+${testId}@flagged.test`);
        await page.locator(`#gform_${formId} input[name="input_6"][value="no"]`).check();
        await expect(page.locator(`#field_${formId}_4`)).toBeHidden();
        await expect(
            page.locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`),
            'the hidden row must still post, or this test checks nothing'
        ).toBeEnabled();
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        expect(
            await helpers.getEntries(request, formId, 'spam'),
            'a hidden Repeater must not mark the entry as spam'
        ).toHaveLength(0);

        const active = await helpers.getEntries(request, formId, 'active');
        expect(active).toHaveLength(1);

        const notes = (await helpers.getEntryNotes(request, active[0].id)).filter(
            (note) => note.note_type === 'gf-zero-spam'
        );
        expect(notes, 'a hidden Repeater must not get a rule-match note').toHaveLength(0);
    });

    test('a top-level Email field hidden by conditional logic is not checked', async ({
        page,
        request,
    }) => {
        // On hide, Gravity Forms resets the field to its default value and, with
        // animation on, leaves it enabled, so the default value is posted.
        await helpers.setFormFields(
            request,
            formId,
            [
                SHOW_REPEATER_RADIO,
                {
                    id: 2,
                    type: 'email',
                    label: 'Email',
                    defaultValue: `default+${testId}@flagged.test`,
                    conditionalLogic: SHOW_WHEN_YES,
                },
            ],
            { enableAnimation: true }
        );
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} input[name="input_6"][value="yes"]`).check();
        await page.locator(`#gform_${formId} input[name="input_6"][value="no"]`).check();
        await expect(page.locator(`#field_${formId}_2`)).toBeHidden();
        await expect(
            page.locator(`#gform_${formId} input[name="input_2"]`),
            'the hidden field must still post, or this test checks nothing'
        ).toBeEnabled();
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        expect(
            await helpers.getEntries(request, formId, 'spam'),
            'a hidden Email field must not mark the entry as spam'
        ).toHaveLength(0);

        const active = await helpers.getEntries(request, formId, 'active');
        expect(active).toHaveLength(1);

        const notes = (await helpers.getEntryNotes(request, active[0].id)).filter(
            (note) => note.note_type === 'gf-zero-spam'
        );
        expect(notes, 'a hidden Email field must not get a rule-match note').toHaveLength(0);
    });

    test('Repeater row notes stop at 20, keep the flag note, and count the rest', async ({
        page,
        request,
    }) => {
        // Rows 1 to 21 match a log rule and row 22 a flag rule: 22 row matches.
        const emails = Array.from(
            { length: 21 },
            (_, index) => `row${index + 1}+${testId}@logged.test`
        );
        const flaggedEmail = `row22+${testId}@flagged.test`;
        emails.push(flaggedEmail);

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [
                { type: 'domain', value: 'logged.test', action: 'log', enabled: true },
                { type: 'domain', value: 'flagged.test', action: 'flag', enabled: true },
            ],
        });

        await page.goto(pageUrl);
        await fillRepeaterRows(page, emails);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        const flagged = findEntry(await helpers.getEntries(request, formId, 'spam'), flaggedEmail);
        expect(flagged, 'a flag match past the note limit must still mark the entry as spam').toHaveLength(1);

        const warnings = (await getZeroSpamNotes(request, flagged[0].id, 'warning')).map(
            (note) => note.value
        );
        expect(warnings, 'the flag note must not be the one left out').toEqual([
            expect.stringContaining(`"${flaggedEmail}" on field #5 in row 22 of Repeater field #4.`),
        ]);

        const infos = (await getZeroSpamNotes(request, flagged[0].id, 'info')).map(
            (note) => note.value
        );
        const rowNotes = infos.filter((note) => note.includes('of Repeater field #4.'));
        const closingNotes = infos.filter((note) => note.includes('more email address'));

        expect(rowNotes, '19 log notes plus 1 flag note make the limit of 20').toHaveLength(19);
        expect(closingNotes).toEqual([
            expect.stringContaining('matched 2 more email addresses in Repeater rows'),
        ]);
    });

    // Gravity Forms saves a Repeater row only when its key starts with a digit, so "1x" is row 1 and "-1" is dropped.
    const postRowWithKey = async (page, key, email) => {
        await page.evaluate(
            ({ id, name, value }) => {
                const input = document.createElement('input');
                input.type = 'hidden';
                input.name = name;
                input.value = value;
                document.getElementById(`gform_${id}`).appendChild(input);
            },
            { id: formId, name: `input_5[${key}]`, value: email }
        );
    };

    test('a Repeater row whose key does not start with a digit is not checked', async ({ page, request }) => {
        const cleanEmail = `clean+${testId}@gravitykit.test`;

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`).fill(cleanEmail);
        await postRowWithKey(page, 'foo', `dropped+${testId}@flagged.test`);
        await postRowWithKey(page, '-1', `minus+${testId}@flagged.test`);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        expect(
            await helpers.getEntries(request, formId, 'spam'),
            'a row Gravity Forms does not save must not mark the entry as spam'
        ).toHaveLength(0);
        expect(findEntry(await helpers.getEntries(request, formId, 'active'), cleanEmail)).toHaveLength(1);
    });

    test('a Repeater row whose key starts with a digit is checked', async ({ page, request }) => {
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} ${ROW_EMAIL_INPUT}`).fill(`clean+${testId}@gravitykit.test`);
        await postRowWithKey(page, '1x', `kept+${testId}@flagged.test`);
        await page.locator(`#gform_submit_button_${formId}`).click();

        await expect(
            page.locator(`#gform_confirmation_wrapper_${formId}`)
        ).toContainText('Thanks for contacting us!');

        expect(
            findEntry(await helpers.getEntries(request, formId, 'spam'), `kept+${testId}@flagged.test`),
            'a row Gravity Forms saves must be checked'
        ).toHaveLength(1);
    });

    test('an Email field set to copy another field is checked against the copied value', async ({
        page,
        request,
    }) => {
        // Gravity Forms saves field 2 from field 7 while the copy option is on.
        const copiedEmail = `copied+${testId}@flagged.test`;

        await helpers.setFormFields(request, formId, [
            { id: 7, type: 'text', label: 'Billing email' },
            {
                id: 2,
                type: 'email',
                label: 'Email',
                enableCopyValuesOption: true,
                copyValuesOptionField: 7,
                copyValuesOptionLabel: 'Same as billing email',
            },
        ]);
        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ type: 'domain', value: 'flagged.test', action: 'flag', enabled: true }],
        });

        await page.goto(pageUrl);
        await page.locator(`#gform_${formId} input[name="input_7"]`).fill(copiedEmail);

        // Post the form as a bot would, without Gravity Forms' script copying the value into field 2 first.
        const status = await page.evaluate(async (id) => {
            const form = document.getElementById(`gform_${id}`);
            const data = new FormData(form);

            data.set('input_2', '');
            data.set('input_2_copy_values_activated', '1');

            const response = await fetch(form.action || window.location.href, {
                method: 'POST',
                body: data,
                credentials: 'same-origin',
            });

            return response.status;
        }, formId);
        expect(status).toBe(200);

        // A direct post also misses Zero Spam's own key, so only the rule's note proves the rule matched.
        const flagged = findEntry(await helpers.getEntries(request, formId, 'spam'), copiedEmail);
        expect(flagged).toHaveLength(1);
        expect(flagged[0]['2'], 'Gravity Forms must have saved the copied address').toBe(copiedEmail);

        const notes = await getZeroSpamNotes(request, flagged[0].id, 'warning');
        expect(
            notes.map((note) => note.value),
            'the copied address must be checked like a typed one'
        ).toContainEqual(expect.stringContaining(`"${copiedEmail}" on field #2.`));
    });
});

test.describe('Zero Spam — rule match notes', () => {
    // Gravity Forms does not validate an Email field with Visibility set to Hidden, so it saves what was posted.
    const POSTED_EMAIL = (domain) =>
        `<b>BOLD</b> <a href="https://example.com/">LINK</a> <span class="zs-marker">MARKER</span> o'brien "q" a&amp;b x@${domain}`;

    let formId;
    let pageId;
    let pageUrl;
    let testId;

    test.beforeEach(async ({ request }) => {
        testId = helpers.generateTestId();
        const data = await helpers.api.setup({
            test_id: testId,
            form: {
                title: 'Rule Match Notes Form',
                fields: [{ id: 1, type: 'text', label: 'First Name', isRequired: true }],
            },
            entries: [],
            skip_view: true,
        });

        if (data.error) {
            throw new Error(`Form creation failed: ${data.error}`);
        }

        formId = data.form_id;

        // The fixture endpoint drops `visibility`, so the fields are saved here.
        await helpers.setFormFields(request, formId, [
            { id: 1, type: 'text', label: 'First Name', isRequired: true },
            { id: 2, type: 'email', label: 'Email', visibility: 'hidden' },
        ]);
        await helpers.setFormZeroSpam(request, formId, true);

        const created = await helpers.createPage(request, {
            title: `ZS Rule Match Notes ${testId}`,
            content: `[gravityform id="${formId}" title="false" description="false" ajax="false"]`,
            slug: `zs-notes-${testId}`,
        });
        pageId = created.page_id;
        pageUrl = created.permalink;
    });

    test.afterEach(async ({ request }) => {
        await helpers.cleanup(testId);

        const pageIds = [pageId].filter(Boolean);
        if (pageIds.length) {
            await helpers.cleanupPages(request, pageIds);
        }

        await helpers.setEmailRules(request, { enabled: false, rules: [], message: '' });
    });

    /**
     * Submits the form as a signed-out visitor, with markup in the Hidden Email field.
     */
    async function submitAsVisitor(browser, email) {
        const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
        const visitor = await context.newPage();

        try {
            await visitor.goto(pageUrl);
            await visitor.locator(`#gform_${formId} input[name="input_1"]`).fill(`Visitor ${testId}`);
            await visitor
                .locator(`#gform_${formId} input[name="input_2"]`)
                .evaluate((input, value) => {
                    input.value = value;
                }, email);
            await visitor.locator(`#gform_submit_button_${formId}`).click();
            await expect(visitor.locator(`#gform_confirmation_wrapper_${formId}`)).toContainText(
                'Thanks for contacting us!'
            );
        } finally {
            await context.close();
        }
    }

    /**
     * Opens the entry screen and returns the Zero Spam rule match note.
     */
    async function openRuleMatchNote(page, entryId) {
        await page.goto(`/wp-admin/admin.php?page=gf_entries&view=entry&id=${formId}&lid=${entryId}`);

        const note = page.locator('.note-content', { hasText: 'Email Rejection Rule matched' });
        await expect(note).toHaveCount(1);

        return note;
    }

    async function expectNoteQuotesEmailAsText(note, email) {
        await expect(note).toContainText(`for email "${email}"`);
        await expect(note.locator('b, a, span.zs-marker')).toHaveCount(0);
    }

    test('a log rule note shows the submitted email as text on the entry screen', async ({
        page,
        request,
        browser,
    }) => {
        const email = POSTED_EMAIL('notes-log.test');

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ id: 'zs-notes-log', type: 'wildcard', value: '*@notes-log.test', action: 'log', enabled: true }],
        });

        await submitAsVisitor(browser, email);

        const active = (await helpers.getEntries(request, formId, 'active')).filter((entry) => entry['2'] === email);
        expect(active, 'Gravity Forms must save the Hidden field as posted').toHaveLength(1);

        await expectNoteQuotesEmailAsText(await openRuleMatchNote(page, active[0].id), email);
    });

    test('a flag rule note shows the submitted email as text on the spam entry screen and in the print view', async ({
        page,
        request,
        browser,
    }) => {
        const email = POSTED_EMAIL('notes-flag.test');

        await helpers.setEmailRules(request, {
            enabled: true,
            rules: [{ id: 'zs-notes-flag', type: 'domain', value: 'notes-flag.test', action: 'flag', enabled: true }],
        });

        await submitAsVisitor(browser, email);

        const spam = (await helpers.getEntries(request, formId, 'spam')).filter((entry) => entry['2'] === email);
        expect(spam, 'the flag rule must mark the entry as spam').toHaveLength(1);

        await expectNoteQuotesEmailAsText(await openRuleMatchNote(page, spam[0].id), email);

        // The print view opens the print dialog on load.
        await page.addInitScript(() => {
            window.print = () => {};
        });
        await page.goto(`/?gf_page=print-entry&fid=${formId}&lid=${spam[0].id}&notes=1`);

        const printedNote = page.locator('.note-content', { hasText: 'Email Rejection Rule matched' });
        await expect(printedNote).toHaveCount(1);
        await expectNoteQuotesEmailAsText(printedNote, email);
    });
});
