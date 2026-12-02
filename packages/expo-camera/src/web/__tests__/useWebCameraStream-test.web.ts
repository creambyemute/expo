/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';

import * as Utils from '../WebCameraUtils';
import { useWebCameraStream } from '../useWebCameraStream';

jest.mock('../WebCameraUtils', () => ({
  ...jest.requireActual('../WebCameraUtils'),
  getPreferredStreamDevice: jest.fn(),
  getStreamDeviceById: jest.fn(),
  findOtherCameraDeviceId: jest.fn(),
  syncTrackCapabilities: jest.fn(),
  stopMediaStream: jest.fn(),
  setVideoSource: jest.fn(),
}));

function createStream(
  id = 'stream-1',
  { label = '', facingMode = 'user' }: { label?: string; facingMode?: string } = {}
): MediaStream {
  const track = {
    label,
    getSettings: () => (facingMode ? { deviceId: id, facingMode } : { deviceId: id }),
  };
  return {
    id,
    active: true,
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
}

function createVideo(readyState: number, videoWidth = 640): HTMLVideoElement {
  const video = document.createElement('video');
  Object.defineProperty(video, 'readyState', { value: readyState, configurable: true });
  Object.defineProperty(video, 'videoWidth', { value: videoWidth, configurable: true });
  return video;
}

function setReadyState(video: HTMLVideoElement, readyState: number) {
  Object.defineProperty(video, 'readyState', { value: readyState, configurable: true });
}

async function renderCameraStream(video: HTMLVideoElement) {
  const onCameraReady = jest.fn();
  const onMountError = jest.fn();
  const ref = { current: video };
  const hook = await renderHook(() =>
    useWebCameraStream(ref, 'front', {}, { onCameraReady, onMountError })
  );
  // Wait for `getPreferredStreamDevice` to settle and the stream effect to run.
  await waitFor(() => {
    const hasStream = jest
      .mocked(Utils.setVideoSource)
      .mock.calls.some(([element, stream]) => element === video && stream !== null);
    expect(hasStream || onMountError.mock.calls.length > 0).toBe(true);
  });
  return { ...hook, onCameraReady, onMountError };
}

describe(useWebCameraStream, () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(Utils.getPreferredStreamDevice).mockResolvedValue(createStream());
  });

  it('does not report the camera as ready before the video has a frame', async () => {
    const video = createVideo(HTMLMediaElement.HAVE_NOTHING, 0);
    const { onCameraReady } = await renderCameraStream(video);

    expect(Utils.setVideoSource).toHaveBeenCalledWith(video, expect.anything());
    expect(onCameraReady).not.toHaveBeenCalled();
  });

  it('reports the camera as ready once the video has a frame to capture', async () => {
    const video = createVideo(HTMLMediaElement.HAVE_NOTHING, 0);
    const { onCameraReady } = await renderCameraStream(video);

    // Some browsers (WebKit) keep a live stream at HAVE_FUTURE_DATA and never settle on HAVE_ENOUGH_DATA.
    setReadyState(video, HTMLMediaElement.HAVE_FUTURE_DATA);
    Object.defineProperty(video, 'videoWidth', { value: 640, configurable: true });
    await act(async () => {
      video.dispatchEvent(new Event('canplay'));
    });

    expect(onCameraReady).toHaveBeenCalledTimes(1);
  });

  it('reports the camera as ready right away if the video is already capturable', async () => {
    const video = createVideo(HTMLMediaElement.HAVE_ENOUGH_DATA);
    const { onCameraReady } = await renderCameraStream(video);

    expect(onCameraReady).toHaveBeenCalledTimes(1);
  });

  it('does not report the camera as ready when the stream cannot be obtained', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(Utils.getPreferredStreamDevice).mockRejectedValue(new Error('NotAllowedError'));
    const video = createVideo(HTMLMediaElement.HAVE_ENOUGH_DATA);
    const { onCameraReady, onMountError } = await renderCameraStream(video);

    expect(onMountError).toHaveBeenCalledTimes(1);
    expect(onCameraReady).not.toHaveBeenCalled();
  });

  it('selects the rear camera by label on initial mount and switches by deviceId when facingMode is unreported', async () => {
    const frontStream = createStream('front', { label: 'Surface Camera Front', facingMode: '' });
    const rearStream = createStream('rear', { label: 'Surface Camera Rear', facingMode: '' });
    jest.mocked(Utils.getPreferredStreamDevice).mockResolvedValue(frontStream);
    jest
      .mocked(Utils.findOtherCameraDeviceId)
      .mockResolvedValueOnce('rear')
      .mockResolvedValueOnce('front');
    jest
      .mocked(Utils.getStreamDeviceById)
      .mockResolvedValueOnce(rearStream)
      .mockResolvedValueOnce(frontStream);

    const video = createVideo(HTMLMediaElement.HAVE_ENOUGH_DATA);
    const ref = { current: video };
    const { result, rerender } = await renderHook(
      ({ facing }: { facing: 'front' | 'back' }) => useWebCameraStream(ref, facing, {}, {}),
      { initialProps: { facing: 'back' } }
    );

    await waitFor(() => {
      expect(Utils.setVideoSource).toHaveBeenCalledWith(video, rearStream);
    });
    expect(result.current.type).toBe('back');
    expect(Utils.stopMediaStream).toHaveBeenCalledWith(frontStream);

    await act(async () => {
      rerender({ facing: 'front' });
    });

    await waitFor(() => {
      expect(Utils.setVideoSource).toHaveBeenCalledWith(video, frontStream);
    });
    expect(Utils.stopMediaStream).toHaveBeenCalledWith(rearStream);
    expect(result.current.type).toBe('front');
  });

  it('stops a stream that finishes opening after unmount', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    jest.mocked(Utils.getPreferredStreamDevice).mockReturnValue(
      new Promise<MediaStream>((resolve) => {
        resolveStream = resolve;
      })
    );

    const video = createVideo(HTMLMediaElement.HAVE_ENOUGH_DATA);
    const ref = { current: video };
    const { unmount } = await renderHook(() => useWebCameraStream(ref, 'front', {}, {}));

    unmount();

    const lateStream = createStream('late');
    await act(async () => {
      resolveStream(lateStream);
    });

    expect(Utils.stopMediaStream).toHaveBeenCalledWith(lateStream);
  });

  it('applies a facing change requested while the camera is still starting', async () => {
    let resolveFirst!: (stream: MediaStream) => void;
    const backStream = createStream('back', { facingMode: 'environment' });
    const frontStream = createStream('front', { facingMode: 'user' });
    jest
      .mocked(Utils.getPreferredStreamDevice)
      .mockReturnValueOnce(
        new Promise<MediaStream>((resolve) => {
          resolveFirst = resolve;
        })
      )
      .mockResolvedValueOnce(frontStream);

    const video = createVideo(HTMLMediaElement.HAVE_ENOUGH_DATA);
    const ref = { current: video };
    const { rerender } = await renderHook(
      ({ facing }: { facing: 'front' | 'back' }) => useWebCameraStream(ref, facing, {}, {}),
      { initialProps: { facing: 'back' } }
    );

    await act(async () => {
      rerender({ facing: 'front' });
    });

    await act(async () => {
      resolveFirst(backStream);
    });

    await waitFor(() => {
      expect(Utils.setVideoSource).toHaveBeenCalledWith(video, frontStream);
    });
  });
});

describe(Utils.isVideoReadyForCapture, () => {
  it('requires a decoded frame with known dimensions', () => {
    expect(Utils.isVideoReadyForCapture(createVideo(HTMLMediaElement.HAVE_METADATA))).toBe(false);
    expect(Utils.isVideoReadyForCapture(createVideo(HTMLMediaElement.HAVE_CURRENT_DATA, 0))).toBe(
      false
    );
    expect(Utils.isVideoReadyForCapture(createVideo(HTMLMediaElement.HAVE_CURRENT_DATA))).toBe(
      true
    );
    expect(Utils.isVideoReadyForCapture(createVideo(HTMLMediaElement.HAVE_ENOUGH_DATA))).toBe(true);
  });
});
