import type { Page } from '@playwright/test'

/** Types into the app's own question dialog (it replaced `window.prompt`) and presses its button. */
export async function answerText(page: Page, text: string, button: string): Promise<void> {
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill(text)
  await dialog.getByRole('button', { name: button, exact: true }).click()
}

/** Presses the yes button of the app's own confirm dialog (it replaced `window.confirm`). */
export async function answerConfirm(page: Page, button: string): Promise<void> {
  await page.getByRole('dialog').getByRole('button', { name: button, exact: true }).click()
}
