// Speech-bubble detection off the main thread. It takes a few hundred ms per page
// on a phone, and in Live mode the main thread is shared with the site being read,
// so running it here keeps scrolling and taps responsive.
import { detectBubbles } from './bubbles.js';

self.onmessage = ({ data: { id, bitmap } }) => {
  try {
    self.postMessage({ id, result: detectBubbles(bitmap) });
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  } finally {
    bitmap.close();
  }
};
