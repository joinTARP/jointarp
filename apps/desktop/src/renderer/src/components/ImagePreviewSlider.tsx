import { PhotoSlider } from "react-photo-view";

import "react-photo-view/dist/react-photo-view.css";

export interface ImagePreviewSliderItem {
  readonly key: string;
  readonly src: string;
  readonly alt: string;
}

export default function ImagePreviewSlider({
  images,
  index,
  visible,
  onIndexChange,
  onClose,
  afterClose,
  portalContainer,
}: {
  readonly images: readonly ImagePreviewSliderItem[];
  readonly index: number;
  readonly visible: boolean;
  readonly onIndexChange: (nextIndex: number) => void;
  readonly onClose: () => void;
  readonly afterClose: () => void;
  readonly portalContainer: HTMLDivElement;
}) {
  return (
    <PhotoSlider
      images={images as ImagePreviewSliderItem[]}
      index={index}
      visible={visible}
      onIndexChange={onIndexChange}
      onClose={onClose}
      afterClose={afterClose}
      portalContainer={portalContainer}
      loop
      maskOpacity={0.92}
      bannerVisible={false}
      className="z-0!"
      photoWrapClassName="[clip-path:inset(3rem_0_0)]"
      photoClassName="box-border object-contain! px-6 pt-20 pb-8 sm:px-12"
    />
  );
}
