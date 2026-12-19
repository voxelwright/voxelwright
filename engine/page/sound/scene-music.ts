// Who has the music: a scene with its own score, or the car's radio (#1972). One of them at a time.
//
// A scene that brings a score sets `scored`. A station that came back by itself (the one left playing last visit) is
// then held silent and comes back when the scene lets go. A station the player picks meanwhile wins: the radio says so
// in `picked`, and the score gives way. `talking` brings whatever station plays down under a scene's voices.
export const sceneMusic = {
  scored: false,
  picked: false,
  talking: false,
}
