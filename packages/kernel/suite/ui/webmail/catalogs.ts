// Every webmail namespace, so a language loads them all before it shows. A test fails when a `*.i18n.ts` is missing here.
import './core.i18n.ts'
import './dialogs.i18n.ts'
import './shell.i18n.ts'
import '../../src/webmail/auth.i18n.ts'
import '../../src/webmail/folders.i18n.ts'
import '../../src/webmail/jmap/client.i18n.ts'
import '../../src/webmail/keys.i18n.ts'
import '../../src/webmail/state/uploads.i18n.ts'
