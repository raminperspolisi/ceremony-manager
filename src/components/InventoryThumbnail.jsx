import { useEffect, useRef, useState } from 'react';
import { readTable } from '../offlineSync';
import { getInventoryImage } from '../inventoryImage';

export default function InventoryThumbnail({ item, className = '', onImageLoaded }) {
  const [loadedImage, setLoadedImage] = useState(null);
  const [failedImageId, setFailedImageId] = useState(null);
  const placeholderRef = useRef(null);
  const itemRef = useRef(item);
  const onImageLoadedRef = useRef(onImageLoaded);
  const itemId = item?.id;
  const itemImage = getInventoryImage(item);
  const image = itemImage
    || (loadedImage?.id === itemId ? loadedImage.image : null);
  const failed = failedImageId === itemId && !itemImage;

  useEffect(() => {
    itemRef.current = item;
    onImageLoadedRef.current = onImageLoaded;
  }, [item, onImageLoaded]);

  useEffect(() => {
    if (!itemId || item?.image !== undefined) return undefined;
    let cancelled = false;
    let observer;

    const loadImage = async () => {
      const { data, error } = await readTable('inventory', {
        columns: 'id, image',
        filters: [{ column: 'id', operator: 'eq', value: itemId }],
        limit: 1,
      });
      if (cancelled) return;
      if (error) {
        console.error(`دریافت تصویر کالای ${itemId} ناموفق بود:`, error.message);
        setFailedImageId(itemId);
        return;
      }

      const loadedImage = getInventoryImage(data?.[0]);
      if (loadedImage) {
        setLoadedImage({ id: itemId, image: loadedImage });
        onImageLoadedRef.current?.({ ...itemRef.current, image: loadedImage });
      } else {
        setFailedImageId(itemId);
      }
    };

    const placeholder = placeholderRef.current;
    if (!placeholder || typeof window.IntersectionObserver !== 'function') {
      void loadImage();
      return () => {
        cancelled = true;
      };
    }

    observer = new window.IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        void loadImage();
      }
    });
    observer.observe(placeholder);

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [itemId, item?.image]);

  if (image && !failed) {
    return (
      <img
        className={`inventory-thumbnail ${className}`}
        src={image}
        alt={`تصویر ${item?.title || 'کالا'}`}
        loading="lazy"
        onError={() => setFailedImageId(itemId)}
      />
    );
  }
  if (!failed && itemId && item?.image === undefined) {
    return (
      <span ref={placeholderRef} className={`inventory-thumbnail ${className}`} aria-hidden="true">
        {item?.title?.trim()?.slice(0, 1) || ''}
      </span>
    );
  }
  return null;
}
