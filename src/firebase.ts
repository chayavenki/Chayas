import { getApps, initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";

type FirebaseClientConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  messagingSenderId?: string;
};

export async function initializeFirebaseAuth() {
  const response = await fetch("/api/config", { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not load application configuration (${response.status}).`);
  const result = await response.json() as { firebaseConfig?: FirebaseClientConfig | null };
  const config = result.firebaseConfig;
  if (!config) return null;
  const app = getApps().find((candidate) => candidate.name === "pulseoptimus-prime")
    ?? initializeApp(config, "pulseoptimus-prime");
  return getAuth(app);
}
