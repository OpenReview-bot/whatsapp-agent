# Landing page

A static sales page for the done-for-you WhatsApp sales agent service, in three versions: Egyptian Arabic, Saudi Arabic and English. The visitor switches between them from the top bar.

- `index.html`: the built page. Open it in a browser; it needs no build step or server.
- `build/content.py`: all page copy, one dictionary per version (`EG`, `SA`, `EN`).
- `build/base.css`: shared styles, following the product palette in `DESIGN.md`.
- `build/build.py`: rebuilds `index.html` from the two files above.

To change the copy, edit `build/content.py`, then run:

```sh
python3 landing-site/build/build.py
```

## Still to decide

Boxes with a dashed amber border are placeholders. They cover the setup price and duration, the care plan price and term, response time and refund policy, how the team reaches the customer's device, what happens if care stops, an optional monthly running-cost example, and the booking link. "Fable" is a working product name.
