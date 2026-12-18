"use client";

import { useState } from "react";
import { useAuth } from "@lib/auth/AuthProvider";
import { useApiKey } from "@lib/auth/useApiKey";
import DashboardHome from "@components/dashboard/DashboardHome";

export default function DashboardPageClient() {
  const { user } = useAuth();
  const { apiKey, loading, error, rotateApiKey } = useApiKey();
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="mx-auto w-full max-w-[900px]">
      <DashboardHome
        apiKey={apiKey}
        keyLoading={loading}
        keyError={error}
        revealed={revealed}
        onToggleReveal={() => setRevealed((value) => !value)}
        onRotateApiKey={rotateApiKey}
        plan={user?.plan}
        role={user?.role}
        dailyRequests={user?.dailyRequests}
        dailyQuotaUsed={user?.dailyQuotaUsed}
        monthlyRequests={user?.monthlyRequests}
        requestsUsed={user?.requestsUsed}
        limit={user?.limit}
        limitPeriod={user?.limitPeriod}
        planExpiresAt={user?.planExpiresAt}
        requestCredits={user?.requestCredits}
        creditExpiresAt={user?.creditExpiresAt}
        remainingRequests={user?.remainingRequests}
      />
    </div>
  );
}
