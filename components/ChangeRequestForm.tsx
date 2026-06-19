"use client";

import { useState } from "react";
import { productionRiskDemo } from "@/lib/demo-fixtures";
import {
  ChangeRequest,
  Environment,
} from "@/lib/types/review";
import {
  ChangeEvent,
  FormEvent,
} from "react";

interface Props {
  onSubmit: (data: ChangeRequest) => void;
}

export default function ChangeRequestForm({ onSubmit }: Props) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [environment, setEnvironment] = useState<Environment>("PRODUCTION");
  const [diff, setDiff] = useState("");

  function loadDemoFixture() {
    setTitle(productionRiskDemo.title);
    setDescription(productionRiskDemo.description);
    setEnvironment(productionRiskDemo.environment);
    setDiff(productionRiskDemo.diff);
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit({
      title,
      description,
      environment,
      diff,
    });
  }

  function handleEnvChange(
    e: ChangeEvent<HTMLSelectElement>
  ) {
    setEnvironment(e.target.value as Environment);
  }

  return (
    <form
      className="space-y-4"
      onSubmit={handleSubmit}
    >
      <button
        className="border px-4 py-2 rounded"
        type="button"
        onClick={loadDemoFixture}
      >
        Load Demo Scenario
      </button>

      <input
        className="w-full border p-2"
        placeholder="Change Title"
        value={title}
        onChange={(e: ChangeEvent<HTMLInputElement>) => setTitle(e.target.value)}
      />

      <textarea
        className="w-full border p-2"
        placeholder="Description"
        value={description}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setDescription(e.target.value)}
      />

      <select
        className="w-full border p-2"
        value={environment}
        onChange={handleEnvChange}
      >
        <option>DEVELOPMENT</option>
        <option>STAGING</option>
        <option>PRODUCTION</option>
      </select>

      <textarea
        className="w-full border p-2 h-48"
        placeholder="Paste git diff"
        value={diff}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setDiff(e.target.value)}
      />

      <button
        className="bg-black text-white px-4 py-2"
        type="submit"
      >
        Review Change
      </button>
    </form>
  );
}