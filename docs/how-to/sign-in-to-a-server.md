# Sign in to a server

Use this guide when Lore Desktop needs you to sign in to a [Lore](../glossary.md#lore) server, for example to clone a repository or to refresh a repository's data.

## When the app asks you to sign in

- **While using a server.** If the server needs a login, or your saved login has expired or was rejected, the app opens your web browser at the server's login page. This happens when you load or list a server's repositories, create a repository on a server, or choose a repository in the Clone dialog. Sign in there, then return to Lore Desktop. The app continues what you started. Clone and its revision lookup share one pending login page; other actions can each open their own. **Sync** and **Push** never open the browser; if your login has lapsed, they can lead to the signed-out banner.
- **When you open a repository.** The app reuses a valid saved login, and renews an expired one without opening the browser while the server still accepts your saved refresh token.
- **When you're signed out.** A banner reads "You're signed out, so repository data can't refresh." Select **Sign in** to start the same browser login.

## Steps

1. **Start the sign-in.** Select **Sign in** on the banner, or repeat the action that asked for it, such as choosing the repository in the Clone dialog.
2. **Sign in in the browser.** Use the account your server administrator gave you.
3. **Return to the app.** Lore Desktop picks up your login and continues.

## If it doesn't work

- **The browser doesn't open or you closed it.** Repeat the action. The banner's **Sign in** button disappears once selected, and a failed sign-in doesn't bring it back until a later background refresh fails.
- **You signed in, but the app still reports that you aren't authorized.** Your account may have no access to that repository. Signing in again usually won't help, because the app only re-runs the login for a rejected token, not for an account without access, and your browser may sign straight back in as the same account. If you have another account with access, sign out of the server in your browser and repeat the action. Otherwise ask the server administrator.
- **The server has no login.** Some servers don't need one. The app skips the browser step for them.
- **The server is unreachable.** The app treats it as having no login. No browser opens, and the action fails with a connection error.

## Related

- [Add a remote and clone a repository](add-a-remote-and-clone.md)
- [Sync and push changes](sync-and-push.md)
