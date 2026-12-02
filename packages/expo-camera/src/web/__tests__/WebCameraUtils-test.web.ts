/**
 * @jest-environment jsdom
 */
import {
  findOtherCameraDeviceId,
  getStreamCameraType,
  isCameraBusyError,
  labelMatchesCameraType,
} from '../WebCameraUtils';

function createStream(label: string, facingMode?: string): MediaStream {
  const track = {
    label,
    getSettings: () => (facingMode ? { deviceId: label, facingMode } : { deviceId: label }),
  };
  return {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
}

describe(labelMatchesCameraType, () => {
  it('matches front and rear camera labels case-insensitively', () => {
    expect(labelMatchesCameraType('Surface Camera Rear', 'back')).toBe(true);
    expect(labelMatchesCameraType('Microsoft Camera Back', 'back')).toBe(true);
    expect(labelMatchesCameraType('Surface Camera Front', 'front')).toBe(true);
    expect(labelMatchesCameraType('FaceTime HD Camera', 'front')).toBe(true);
    expect(labelMatchesCameraType('Integrated Webcam', 'back')).toBe(false);
  });
});

describe(getStreamCameraType, () => {
  it('prefers facingMode and falls back to track label', () => {
    expect(getStreamCameraType(createStream('Camera', 'environment'))).toBe('back');
    expect(getStreamCameraType(createStream('Surface Camera Rear'))).toBe('back');
    expect(getStreamCameraType(createStream('Surface Camera Front'))).toBe('front');
    expect(getStreamCameraType(createStream('USB Webcam'))).toBeNull();
  });
});

describe(findOtherCameraDeviceId, () => {
  const setDevices = (devices: { kind: string; deviceId: string; label: string }[]) => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { enumerateDevices: jest.fn().mockResolvedValue(devices) },
    });
  };

  it('prefers a camera whose label matches the requested type', async () => {
    setDevices([
      { kind: 'videoinput', deviceId: 'front', label: 'Surface Camera Front' },
      { kind: 'videoinput', deviceId: 'usb', label: 'USB Camera' },
      { kind: 'videoinput', deviceId: 'rear', label: 'Surface Camera Rear' },
    ]);

    await expect(findOtherCameraDeviceId('back', 'front', false)).resolves.toBe('rear');
    await expect(findOtherCameraDeviceId('front', 'rear', false)).resolves.toBe('front');
  });

  it('cycles to the next camera when orNextCamera is true and ignores devices without deviceId', async () => {
    setDevices([
      { kind: 'videoinput', deviceId: 'cam-1', label: 'Integrated Webcam' },
      { kind: 'videoinput', deviceId: '', label: 'Unpermitted Camera' },
      { kind: 'videoinput', deviceId: 'cam-2', label: 'External Webcam' },
    ]);

    await expect(findOtherCameraDeviceId('back', 'cam-1', false)).resolves.toBeNull();
    await expect(findOtherCameraDeviceId('back', 'cam-1', true)).resolves.toBe('cam-2');
    await expect(findOtherCameraDeviceId('front', 'cam-2', true)).resolves.toBe('cam-1');
  });
});

describe(isCameraBusyError, () => {
  it('identifies NotReadableError and AbortError', () => {
    expect(isCameraBusyError({ name: 'NotReadableError' })).toBe(true);
    expect(isCameraBusyError({ name: 'AbortError' })).toBe(true);
    expect(isCameraBusyError({ name: 'NotAllowedError' })).toBe(false);
  });
});
