"""Run Aura RAG 110-question evaluation benchmark against local FastAPI + pgvector."""

import asyncio
import json
from app.db.session import AsyncSessionLocal, init_db
from app.api.v1.endpoints.eval import run_evaluation


async def main() -> None:
    await init_db()
    async with AsyncSessionLocal() as session:
        result = await run_evaluation(
            max_cases=110,
            top_k=5,
            min_score=0.42,
            current_user={"sub": "usr-demo", "role": "DEMO"},
            db=session,
        )
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
