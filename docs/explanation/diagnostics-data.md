# Diagnostics data

Lore Desktop can measure how long Lore commands and common actions take, so slow operations can be found and fixed. This page lists exactly what that measurement holds, and what it never holds.

## Who sends it

The open-source build of Lore Desktop sends nothing.

Some builds can report diagnostics to Epic. Those builds ask you first, and send nothing unless you choose **Share diagnostics**. You can change your choice at any time in **Settings → Privacy**.

When this list changes, those builds ask for your choice again.

## What every record carries

- Build details sent with every record: the app's version, the kind of build (for example a development, nightly or release build), the operating system and processor type, and, in builds that report to a shared collector, a fixed name for that collector. None of this is about you or your repository.

## What one command record holds

Each Lore command the app runs produces one record. A record holds:

- The command name, such as `branchList`, and the lane it ran on, which says whether it ran inside the app or in a background worker.
- Timings: when the command was queued, sent, started, finished, and handled, and how long each phase between those took.
- Whether the command waited for a lock, and the kind of lock: repository, shared store, or unknown.
- Which other commands might have been holding that lock: their command names and how long they had been running. Nothing else about them.
- How many events the command produced, and how many commands were already running when it started.
- Rough size buckets for the repository: the number of files, revisions, and branches, each as a range such as "1k-10k", never an exact count.
- Whether the repository view is full or partial, whether the repository uses a shared store, and whether the command ran cold or warm.
- The outcome: the status code, the Lore error code if there was one, and whether the command was cancelled.
- A random correlation id and a random command id, so related records can be grouped. The command id is created by the app's main process for each command, so neither carries anything about you or your repository.

## Operation records

An operation is one action, such as opening a repository, selecting a file, expanding a folder, switching branch, syncing, committing, a background refresh, opening the Branches or History list, or opening Branch Explorer. Each operation produces one record. A record holds:

- The kind of operation, and why it ran: you did something, files changed on disk, the repository's `.lore` folder changed, a write finished, the app started, a plugin asked, or a timer fired.
- A random operation id, created by the app's main process for each operation. It groups the operation's own record with the records of its commands, and carries nothing about you or your repository.
- Timings: when the operation started, when its result was first shown on screen, and when it finished. If the app could not measure the moment the result was drawn, for example because its window was hidden, the "first shown" time is an estimate, and a flag in the record says so.
- The outcome: finished, failed, cancelled, replaced by a newer operation, or abandoned.
- Which Lore commands it started, which it joined because they were already running, and how many results it reused from cache. Commands appear only as random command ids.
- Calls between the app's window and its background process, with how long each took and whether it succeeded. Call names come from a fixed list: `loadRepositoryFile`, `getRepositoryFs`, `getActiveViewRules`, `loadRepository`, `normalizeRepositoryPath`, `getPathBasename`, `removeTempFile`.
- How many command ids, and how many calls or steps, were left out because the record was full.
- Whether another operation caused this one, or replaced it, as a random operation id.
- For an operation caused by a change to the `.lore` folder, which kinds of entry changed: configuration, lock, view, identity, or other. Never their names or paths.
- How many times the screen stalled while the operation ran, when that was measured.
- The same size buckets and repository details as a command record: file, revision and branch ranges, full or partial view, and shared store use.

## Startup

Once each time the app runs, one record holds when the process started, when the app was ready, when the window was shown, and when the first usable screen appeared, and whether that screen was the file tree or the repository list.

## State saves

The app saves its state as you work. Once per session, one record summarises those saves: how many there were; the typical, slow and worst times to send, prepare and write a save; and a size range for the saved state, such as "100KB-1MB". It also says whether the summary was written at quit or because the session reached its limit.

## `.lore` change counts

Once per session, one record counts how many changes to the repository's `.lore` folder reached the app's window, and how many of those it set aside because they were the app's own writes or because a write was already in progress. Changes that the app's background process filters out earlier, because the app's own Lore commands caused them, are not counted.

## What is never sent

- File paths or file names
- Repository names or branch names
- The text of view rules
- Commit messages
- User names or email addresses
- The text of error messages

## The local copy

The app also writes these records to a file in the app's logs folder. Each running instance of the app writes its own file, named `diagnostics-<process id>.jsonl`, and files left by older instances are pruned. These files stay on your computer. You can open one to see exactly what a record looks like.

The local file also holds these kinds of record, which are never sent:

- One record each time a background Lore process starts or exits: its role, its process ID, the command that started it, its exit code, how long it ran, why it ended and how many commands it still had pending that had not already been cancelled.
- Once a minute, the memory and CPU use of each of the app's processes, with their roles and process IDs, plus how many processes are running.
- Each time the app's background process was blocked for longer than a second: how long it was blocked, and which Lore commands and user actions were running, by name and age.
- Each time a window stopped responding: which kind of window it was (main, About or other), which Lore commands and user actions were running, and how long it stayed unresponsive.
- Once a minute, if the app's window kept itself busy for longer than 200 milliseconds at a time: that 200 millisecond threshold, which kind of window it was, how many times that happened, the total and longest time in milliseconds, and how many of those times each kind of user action was running. Paths and IDs are not recorded.
- When a Lore command runs much longer than expected (30 seconds for reading, 5 minutes for cloning, syncing, pushing and similar), and again at twice and four times that if it keeps running; also each command still running when the app quits. Each record holds the command's name, how it runs (in the app or in a background process), the threshold and how far past it the command is, with and without time spent in a dialog such as a credential prompt, what it was waiting for, whether Lore warned that it was waiting for a lock and on which kind of lock, which of the app's other commands might be holding it up (by name, how they run and their age), and the size ranges of the repository's files, revisions and branches. Paths, repository names and IDs are not recorded.
- Each Lore command that was still running when the app last ended without quitting normally, for example after a crash: its name, how it ran, what it was waiting for, how long it had been running and when it started, whether Lore warned that it was waiting for a lock, how far past its threshold it got, roughly when the app ended, and how many newer commands were left out to keep the file small. While commands run, each instance keeps a small `inflight-<process id>.json` file in the same folder to make this possible, and removes it when they finish or the app quits. Paths, repository names and IDs are not recorded.
- When Electron reports that one of the app's processes ended (a window's page, the console panel's page, the graphics process, a background Lore process or another helper process): its role, which kind of window it belonged to (main, About, console or other, for a page), why it ended, its exit code, whether it ended cleanly and whether the app had asked it to stop. Electron does not report every exit: a background Lore process that stops normally is recorded only by its start and exit record above, so a missing record does not mean the process is still running. Process names, paths and IDs are not recorded.
