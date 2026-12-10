# Quick phrases

Things you type dozens of times a day, filled into the input box with one click: a ⚡ button joins the input box's bar; pick a line and it's added after what you're typing (it isn't sent).

![Quick phrases](screenshot.png)

- Comes with "Go on", "Commit what you have", "Run the tests and fix any failures" and "Explain what you just changed and why" (in Chinese when Gerdr is in Chinese).
- Make them your own: find "Edit quick phrases" in the command palette (prefix+:), one per line. They're kept in this browser / App.
- Select text in a conversation, right-click → "Quote in input box", and it's filled into that conversation's input box as a `> ` quote (in the desktop and Android Apps; a browser keeps its own context menu).

Add-on features used: `g.composerAction` for the input box's bar button, `g.contextMenu` for the context menu item, `g.command` for the command, `g.storage`.
