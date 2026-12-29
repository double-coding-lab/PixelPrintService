import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { View } from 'react-native-web';
import player from 'lottie-web/build/player/lottie_light';

/** Web 预览适配导入动画的本地 source、布局、播放进度及常用命令。 */
export default forwardRef(function LottieView(
  {
    source,
    style,
    autoPlay = false,
    loop = true,
    speed = 1,
    progress,
    resizeMode = 'contain',
    onAnimationFinish,
    onAnimationLoaded,
    onAnimationFailure,
    testID,
  },
  ref,
) {
  const container = useRef(null);
  const current = useRef(null);
  const callbacks = useRef({});
  callbacks.current = { onAnimationFinish, onAnimationLoaded, onAnimationFailure };
  useImperativeHandle(
    ref,
    () => ({
      play(start, end) {
        const animation = current.current;
        if (Number.isFinite(start) && Number.isFinite(end))
          animation?.playSegments([start, end], true);
        else animation?.play();
      },
      pause() {
        current.current?.pause();
      },
      resume() {
        current.current?.play();
      },
      reset() {
        current.current?.stop();
      },
    }),
    [],
  );
  useEffect(() => {
    if (!container.current || !source || typeof source !== 'object') return;
    const animation = player.loadAnimation({
      container: container.current,
      renderer: 'svg',
      loop,
      autoplay: autoPlay,
      animationData: structuredClone(source),
      rendererSettings: {
        preserveAspectRatio:
          resizeMode === 'cover'
            ? 'xMidYMid slice'
            : resizeMode === 'center'
              ? 'xMidYMid'
              : 'xMidYMid meet',
      },
    });
    current.current = animation;
    animation.addEventListener('DOMLoaded', () => callbacks.current.onAnimationLoaded?.());
    animation.addEventListener('complete', () => callbacks.current.onAnimationFinish?.(false));
    animation.addEventListener('data_failed', () =>
      callbacks.current.onAnimationFailure?.('动画数据加载失败'),
    );
    return () => {
      current.current = null;
      animation.destroy();
    };
  }, [source, autoPlay, loop, resizeMode]);
  useEffect(() => {
    current.current?.setSpeed(speed);
  }, [source, autoPlay, loop, resizeMode, speed]);
  useEffect(() => {
    if (Number.isFinite(progress) && current.current) {
      const frame =
        Math.max(0, Math.min(1, progress)) * Math.max(0, current.current.totalFrames - 1);
      current.current.goToAndStop(frame, true);
    }
  }, [source, autoPlay, loop, resizeMode, progress]);
  return React.createElement(View, { ref: container, style, testID });
});
