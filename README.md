# LilVoice

Studio-quality voice calls between two computers on your home network, with each person's voice available to OBS as its own audio source.

## Set up (once per computer)

1. Run **Start LilVoice.bat** (Node.js is needed for the first run).
2. Run **Allow Through Firewall.bat** and accept the administrator prompt. Your home network must be set to Private in Windows.

## Make a call

1. Open LilVoice on both computers.
2. Press **Call** on either one. It finds the other computer by itself.
3. Press **Answer** on the other.

If Call finds no one (for example the computers are on different wifi networks), press **Show my code** on one computer and type that code on the other.

## Record each voice separately in OBS

On the computer running OBS, with LilVoice open:

1. In LilVoice, press **Copy link** next to *Their voice*.
2. In OBS: Sources → + → **Browser** → paste the link as the URL → tick **Control audio via OBS** → OK.
3. Repeat with the *My voice* link.

Each Browser source now has its own channel in the OBS Audio Mixer. Name them after each person, and in Advanced Audio Properties give each its own track if you want separate files or tracks in the recording.

Tips:

- The sources are silent until a call is connected, and reconnect by themselves if LilVoice is restarted.
- Use the *My voice* link rather than adding your microphone to OBS directly. Both voices then arrive the same way and stay in step with each other.
- Leave Audio Monitoring off for both sources, or you will hear the call twice.
- **Mute** in LilVoice also silences your voice in OBS.

## Sound

- Voices are sent at 48 kHz, 256 kbps, straight between the two computers.
- **Studio sound** (on by default) sends your microphone untouched: no echo removal, noise removal or automatic volume. Wear headphones. Turn it off if someone is on speakers.
- The volume slider only changes how loud the other person is for you; it does not change the recording.

## Good to know

- Calls are for two people.
- Only the computer running LilVoice can open its OBS links; other computers on the network cannot listen in.
- Your network address is never shown on screen.
