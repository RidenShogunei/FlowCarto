from fastapi import FastAPI

from .checkout import router as checkout_router
from .counter import router as counter_router

app = FastAPI(title="结算服务")
app.include_router(checkout_router, prefix="/checkout")
app.include_router(counter_router, prefix="/counter")
