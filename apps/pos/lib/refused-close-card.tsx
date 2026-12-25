import { useState } from 'react';
import { Button, Text, VStack } from '@tallyui/components';
import type { ServerCapabilities } from '@tallyui/core';
import type { useRegisterSession } from '@tallyui/pos';
import type { useApprovalSheet } from './approval-sheet';
import { useAppT } from './use-app-t';

export function storeApprovesCloses(capabilities: ServerCapabilities | undefined) {
  return (capabilities?.register ?? 0) >= 3 && capabilities?.registerApproval !== undefined;
}

export function RefusedCloseCard({ register, reapprove, className }: {
  register: ReturnType<typeof useRegisterSession>; reapprove: ReturnType<typeof useApprovalSheet>['reapprove']; className?: string;
}) {
  const t = useAppT();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approvalNeeded } = register;
  if (!approvalNeeded) return null;

  const approve = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await reapprove(approvalNeeded);
      if (result) await register.actions.reapproveClosure({
        closureId: approvalNeeded.closureId, approval: result.approval, approvedBy: result.approvedBy,
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <VStack testID="refused-close" className={className} space="sm">
      <Text className="font-semibold">{t('vendurepos.refused_close.title')}</Text>
      <Text>{t('vendurepos.refused_close.text')}</Text>
      <Button testID="refused-close-approve" disabled={pending} onPress={() => void approve()}>
        <Text>{t('vendurepos.refused_close.approve')}</Text>
      </Button>
      {error ? <Text testID="refused-close-error" accessibilityRole="alert" className="text-destructive">{error}</Text> : null}
    </VStack>
  );
}
