import os

from fastapi import APIRouter

from .eligibility import is_eligible
from .pricing import calculate_discount

router = APIRouter()


def is_counter_coupon_enabled() -> bool:
    """门店开关"""
    return os.getenv("COUNTER_COUPON_ENABLED") == "1"


@router.post("/coupon", summary="门店代下单")
def counter_coupon(is_member: bool, order_total: int = 120):
    if not is_counter_coupon_enabled():
        return {"outcome": "门店优惠未开启"}
    if not is_eligible(is_member):
        return {"outcome": "拒绝用券", "reason": "仅限会员"}
    discount = calculate_discount(order_total)
    return {"outcome": "可以用券", "discount": discount}
