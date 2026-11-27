// Optional spoken announcements via the Web Speech API.

export const voiceSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;

export function speak(text) {
  if (!voiceSupported || !text) return;
  try {
    window.speechSynthesis.cancel(); // never stack duplicate announcements
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 0.95;
    u.pitch = 1;
    window.speechSynthesis.speak(u);
  } catch {
    /* speech is a nice-to-have */
  }
}

export function stopSpeaking() {
  if (voiceSupported) window.speechSynthesis.cancel();
}
