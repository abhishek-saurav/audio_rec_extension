export async function getMediaStream(streamId, drmBypass) {
  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: drmBypass ? 'desktop' : 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  };

  return await navigator.mediaDevices.getUserMedia(constraints);
}
