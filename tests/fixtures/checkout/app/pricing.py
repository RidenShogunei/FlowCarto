def calculate_discount(order_total: int) -> int:
    """计算优惠"""
    return min(order_total, 10)
