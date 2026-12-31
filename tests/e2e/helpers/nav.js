'use strict';

// The dashboard nav is grouped into collapsible sections that start closed
// (except "overview"). A real user opens a group, then clicks the page.
// E2E tests must do the same instead of clicking hidden items directly.

async function openView(page, view) {
  const item = page.locator('[data-view="' + view + '"]');
  const groupId = await item.evaluate((el) => {
    const group = el.closest('.nav-group');
    return group ? group.dataset.group : null;
  });
  if (groupId) {
    const toggle = page.locator('.nav-group[data-group="' + groupId + '"] .nav-group-toggle');
    if (await toggle.count()) {
      const expanded = await toggle.getAttribute('aria-expanded');
      if (expanded !== 'true') await toggle.click();
    }
  }
  await item.click();
}

module.exports = { openView };
