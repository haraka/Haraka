import type { Translation } from 'haraka/i18n'
import type { signInHint } from './sign-in-hint.i18n.ts'

const fr: Translation<typeof signInHint.en> = {
  hint: 'Vérifiez votre mot de passe. Après de nombreuses tentatives échouées, la connexion est suspendue pendant quelques minutes.',
}
export default fr
