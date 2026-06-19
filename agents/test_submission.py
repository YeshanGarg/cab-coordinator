#!/usr/bin/env python3
"""
End-to-end test: Submit a change request and monitor agent responses.
"""
import asyncio
import json
import logging
from datetime import datetime

import httpx
from band import Agent
from band.config import load_agent_config

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("test_submission")

TEST_CHANGE_REQUEST = {
    "title": "Add caching layer to user API",
    "description": "Implement Redis-based caching for frequently accessed user profiles to reduce database load and improve response times.",
    "diff": """
--- a/services/user_api/handlers.py
+++ b/services/user_api/handlers.py
@@ -1,6 +1,12 @@
 import asyncio
 from fastapi import FastAPI
+import redis.asyncio as redis
+
+# Initialize Redis cache
+redis_client = None
+async def init_redis():
+    global redis_client
+    redis_client = await redis.from_url("redis://localhost:6379")
 
 app = FastAPI()
 
@@ -10,10 +16,18 @@ async def get_user_profile(user_id: int):
     '''Get user profile by ID'''
+    cache_key = f"user:{user_id}"
+    cached = await redis_client.get(cache_key)
+    if cached:
+        return json.loads(cached)
+    
     user = await db.query(User).filter(User.id == user_id).first()
     if not user:
         raise HTTPException(status_code=404)
+    
+    await redis_client.setex(cache_key, 3600, json.dumps(user.dict()))
     return user
""",
    "environment": "PRODUCTION",
    "githubUrl": "https://github.com/example/repo/pull/1234",
}

async def submit_change_request():
    """Submit a test change request via the API."""
    logger.info("Submitting test change request...")
    
    async with httpx.AsyncClient(timeout=30.0) as client:
        try:
            response = await client.post(
                "http://localhost:3000/api/review",
                json=TEST_CHANGE_REQUEST,
            )
            response.raise_for_status()
            result = response.json()
            logger.info(f"✅ Submission successful: {json.dumps(result, indent=2)}")
            return result.get("reviewId")
        except httpx.HTTPError as e:
            logger.error(f"❌ Submission failed: {e}")
            return None

async def monitor_messages(review_id: str, timeout: int = 120):
    """Poll Band API for agent messages related to this review."""
    if not review_id:
        logger.warning("No review ID to monitor")
        return

    logger.info(f"Monitoring messages for Review ID: {review_id}")
    start_time = datetime.now()

    async with httpx.AsyncClient(timeout=30.0) as client:
        while (datetime.now() - start_time).total_seconds() < timeout:
            try:
                # Query for messages mentioning this review
                response = await client.get(
                    "https://app.band.ai/api/v1/agent/chats",
                    headers={"Authorization": f"Bearer {Agent.current().runtime.platform_token}"},
                )
                
                if response.status_code == 200:
                    chats = response.json()
                    for chat in chats:
                        # Log any messages containing the review ID
                        if review_id in str(chat):
                            logger.info(f"Found message in chat {chat.get('id')}: {chat}")
                
                await asyncio.sleep(5)
            except Exception as e:
                logger.warning(f"Monitor polling error: {e}")
                await asyncio.sleep(5)

    logger.info("Monitoring complete")

async def main():
    logger.info("=" * 80)
    logger.info("TEST: End-to-End Agent Communication")
    logger.info("=" * 80)
    
    # Step 1: Submit change request
    review_id = await submit_change_request()
    
    # Step 2: Monitor responses for 2 minutes
    if review_id:
        await monitor_messages(review_id, timeout=120)
    
    logger.info("=" * 80)
    logger.info("TEST COMPLETE")
    logger.info("=" * 80)

if __name__ == "__main__":
    asyncio.run(main())
