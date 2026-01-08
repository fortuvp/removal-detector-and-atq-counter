// src/queries.ts
// GraphQL query designed for Envio Hyperindex-style schemas.
// If your schema differs, adjust entity name or fields below.

export const QUERY_ITEMS = /* GraphQL */ `
  query ItemsPage(
    $registry: String!
    $limit: Int!
    $offset: Int!
  ) {
    LItem: LItem(
      where: {
        registryAddress: { _eq: $registry }
      }
      limit: $limit
      offset: $offset
      order_by: { latestRequestSubmissionTime: desc }
    ) {
      id
      itemID
      registryAddress
      status
      numberOfRequests
      data
      latestRequestSubmissionTime
      latestRequestResolutionTime
      latestRequester
      latestChallenger
      requests(order_by: { submissionTime: desc }, limit: 20) {
        id
        submissionTime
        resolutionTime
        disputed
        resolved
        requester
        challenger
        disputeID
        disputeOutcome
        finalRuling
        requestType
      }
    }
  }
`;
