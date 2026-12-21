from fastapi import APIRouter

from .eligibility import is_eligible
from .pricing import calculate_discount

router = APIRouter()


@router.post("/coupon", summary="线上结算")
def checkout_coupon(is_member: bool, order_total: int = 120):
    if not is_eligible(is_member):
        return {"outcome": "拒绝用券", "reason": "仅限会员"}
    discount = calculate_discount(order_total)
    return {"outcome": "可以用券", "discount": discount}
