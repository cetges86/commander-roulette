# Commander Roulette

Lets chance pick which Commander deck each player brings to the table.

## Run it

Double-click `index.html`, or from this folder run a local server:

```sh
python3 -m http.server 8000
# then open http://localhost:8000
```

## Use it

- **SPIN** (or press Space) picks a deck for both players. **Re-spin** under a reel picks again for that player only.
- **🎰 Slot / 🎠 Carousel** switches the animation.
- **No duplicates** stops both players from getting the same deck.
- **Deck Pool**: add a deck by typing its commander's name (it autocompletes). The card art comes from [Scryfall](https://scryfall.com). Each deck has a toggle for each player, which decides whose spins it can come up in.
- Click a player's name to rename them.

Decks are saved in this browser's storage. Use **Export** to save a backup file and **Import** to restore it or move it to another device.
To change the starter list (what **Reset to starter list** loads), edit `decks.js`.
