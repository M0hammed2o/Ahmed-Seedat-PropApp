import { PageLoading } from '@/components/ui/PageLoading';

// Shown while any cemetery screen loads its data (covers every nested cemetery route without its own loading file).
export default function CemeteryLoading() {
  return <PageLoading rows={6} />;
}
