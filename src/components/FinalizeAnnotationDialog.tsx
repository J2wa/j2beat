import { useEffect, useRef } from 'react';
import { Database } from 'lucide-react';
import { Button } from './BrandSystem';

export function FinalizeAnnotationDialog({ trackName, database, saving, error, onReview, onClose, onFinalize }: {
  trackName: string;
  database: boolean;
  saving: boolean;
  error: string | null;
  onReview: () => void;
  onClose: () => void;
  onFinalize: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog ref={ref} className="guidance-dialog" aria-labelledby="finalize-title" aria-describedby="finalize-description"
      onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
      <span className="guidance-icon"><Database size={20} aria-hidden="true" /></span>
      <h2 id="finalize-title">Finalize this song first?</h2>
      <p id="finalize-description">
        {database
          ? <>Submit the annotation for <strong>{trackName}</strong> to the database before generating another.</>
          : <>Save the final annotation for <strong>{trackName}</strong> before generating another.</>}
      </p>
      {error && <p role="alert" className="error-notice">{error}</p>}
      <div className="guidance-actions">
        <Button disabled={saving} onClick={onReview}>Review draft</Button>
        <Button variant="primary" disabled={saving} onClick={onFinalize}>
          {saving ? 'Submitting…' : database ? 'Finalize and submit' : 'Finalize annotation'}
        </Button>
      </div>
    </dialog>
  );
}
