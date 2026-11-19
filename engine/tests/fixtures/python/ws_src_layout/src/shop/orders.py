"""The order service; it imports its model by absolute name."""

from shop.models import Order


class OrderService:
    def place_order(self, order: Order) -> float:
        return order.total()
