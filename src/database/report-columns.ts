/**
 * Large columns that no report or list scan reads. Leaving them out is a large part
 * of the load time, and Prisma's types make reading one of them a compile error.
 */
export const omitHeavy = {
  order: { taxLines: true, discountCodes: true, additionalDetails: true, shopifyNote: true },
  shipment: { trackingHistory: true, walletTransactions: true },
  return: { trackingHistory: true, reverseShipmentHistory: true, pickupCustomerResponse: true, issuePhotoPaths: true },
} as const;
