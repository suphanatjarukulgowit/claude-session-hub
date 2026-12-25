# Claude session hub

One local page for every Claude Code session on this Mac, with an inbox of the questions Claude is
waiting on.

## Demo

https://github.com/user-attachments/assets/b11cd99e-cd12-4ef6-a459-fb4adf9df33e

72 seconds, no sound. The sessions in it are made up.

## Start

Open **Claude Session Hub** in Applications. It starts the server when none is running. Closing the window
keeps the hub running; quitting stops the server, unless you started that one with `npm start`.

**Shift-Command-L** brings the hub to the front from any app, also when its window is closed. It works while the
hub is running, not after you quit it. It takes these keys from every other app: change `listenForShortcut` in
`app/Hub.swift` to use different ones.

`npm run app` builds the app and installs it. It needs Apple's command line tools. macOS then asks once to
let it into your Documents folder, where this folder is. The app runs the code in this folder, so after a
change to `server.js` or `src/` quit it and open it again. Build it again only when `app/` changed or this
folder moved; macOS then asks again. What the server printed is in `data/server.log`.

Without the app: `npm start`, then open http://localhost:4123. `PORT=4124 npm start` uses another port.

To send replies straight from the page, sign the `claude` command in once with `claude auth login`.

## Main and sub sessions

Sessions are nested as in the app's sidebar: one that another session started sits under it, unless you
moved it to the top level. Your own sections of that sidebar come first, in the same order, then the other
sessions by folder. An empty section is left out. Sections, folders and main sessions fold, and stay folded
after you close the app. A folded one shows the pending count of everything under it.

## Beside the chat

A session's pending questions sit to the right of its chat, each with its own answer buttons, and the chat box
stays below the chat. In a window narrower than 1160 px they fold up above the chat box instead.

## What counts as a question

- The next-step box and the question picker in the Claude app.
- A turn that ends in a question, or has one in its last three paragraphs.
- A turn the app marked as stopped on something you have to do.

A question further up in a long message is not picked up, nor is one inside quotation marks or code.
Now and then a rhetorical question is; mark it solved.

## Pending and solved

Only you solve a question. Auto-fix events, messages from other sessions and background tasks never do.

- A reply written under a question quotes it, and solves that one.
- The chat box answers the newest open question. **Answering** above it names that question; pick
  another one, or "No question, just a message". What you send or copy starts with the question.
- A click on an answer button in Claude solves the question that has that button.
- Any other message you type in Claude solves the question asked last, even when it is about something else.
  Your words are shown beside it under Solved, so you can move it back.
- When Claude asks the same thing again, the two become one entry with a count. Questions that name
  different pull requests or tickets stay apart.
- One answer also closes other open questions about the same pull request or ticket in much the same words,
  and a summary of open questions once each of them is answered.
- **Mark solved**, **Mark all solved** for a session, and **Move back to pending** override all of this.

## Sending

An answer button answers in one click. The hub adds **Yes** and **No** to a question Claude asked in plain
text, when one of them answers it. With text already typed, a button adds its answer to the text instead.

| Session | What happens |
|---|---|
| Closed, `claude` signed in | The hub resumes it with `claude -p --resume`, in its own folder and permission mode |
| Open in the app, or `claude` signed out | A small helper app opens the session in the Claude app, puts the question with your answer in its message box and sends it, while you carry on in another app |
| Showing a question in the app | The helper opens the session and presses the options you picked, in the same way. With several questions, pick them all, then **Send answers** |
| Showing a permission prompt | Nothing is sent. You answer it in the app |

The Claude app has no way for another program to send a message, so the helper, `Claude Hub Typist`, works
its window. macOS asks once: System Settings, Privacy & Security, Accessibility. It is an app of its own, so
the permission goes to it alone. It touches only the Claude app, and sends nothing when another session is on
screen, the message box already had text in it, or a prompt is waiting. It finds the box by the label
`Prompt`; if an app update renames it, change `MESSAGE_BOX` in `src/typist.js`. Changing `typist/main.swift`
builds a new helper, which macOS asks about again. **Copy and open in Claude** does it by hand.

The Claude app stays in the background for this. It comes to the front only when the helper cannot do it from
there: you are using the Claude app yourself, another session has the same title, the session's row is not
showing in the sidebar, or the message box did not take the text as it is. `data/server.log` says which. The
helper then opens the session by its link, pastes the text, presses Return and comes back. Either way the
Claude app is left on the session it sent to.

An open session is never resumed: two processes writing one transcript would split the conversation.
Nobody can answer a permission prompt during a resumed run, so anything that would ask is denied, and
a session set to skip permission prompts runs in `manual` mode here.

You never have to wait before you answer the next question. Replies queue up, and **Take back** returns one to
its box until it is on its way:

- Replies to one session go out in order. To a closed session, the next one goes once Claude is done with the last.
- Different closed sessions run side by side. The Claude app is handed one reply at a time.
- When the Claude app has to come to the front, the hub waits until you have not touched the keyboard or mouse for
  1.5 seconds, in any app. The Claude app takes a reply only in the session it has on screen, so when you switch to another session in
  those few seconds, nothing is lost: the hub tries again at your next pause, up to four times in all.
- A reply that fails keeps its text, says why, and does not hold up the others: **Try again**, **Edit** or **Discard**.

Closing the hub while Claude works does not stop Claude; the next start picks the reply up again. Replies that
were still waiting are not sent by themselves after a restart. They are kept, with **Try again**.

## Privacy

The page is served on 127.0.0.1 only and loads nothing from the internet. The hub reads
`~/.claude/projects`, `~/.claude/sessions`, the app's `claude-code-sessions` folder and, for the sections of
its sidebar, the app's settings file `claude_desktop_config.json`. It writes only to its own `data/`
folder: your marks, actions the app noted, and the last reply per session. These are internal files of
Claude, so an update of the app can change them.

## Tests

```sh
npm test
```
