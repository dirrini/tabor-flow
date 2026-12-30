export const authSchema = `#graphql

  type User {
    id: ID!
    name: String!
    email: String!
    role: String!
    emailVerified: Boolean!
    tenant: Tenant!
  }

  type Tenant {
    id: ID!
    name: String!
    slug: String!
    plan: String!
    subscriptionStatus: String!
    premiumSubscription: PremiumSubscription
    premiumExpiresAt: String
    usage: WorkspacePlanUsage!
  }

  type PremiumPrices {
    monthly: Float
    annual: Float
  }

  type PremiumSubscription {
    id: ID!
    status: String!
    billingCycle: String!
    amount: Float!
  }

  type WorkspacePlanUsage {
    users: Int!
    userLimit: Int
    activeProjects: Int!
    activeProjectLimit: Int
    consolidatedTimeline: Boolean!
  }

  type CheckoutSession {
    id: String!
    url: String!
  }

  type PixPayment {
    id: String!
    encodedImage: String!
    payload: String!
    expirationDate: String
    status: String!
  }

  type PaymentStatus {
    id: String!
    status: String!
    paid: Boolean!
  }

  type AuthPayload {
    token: String!
    user: User!
  }

  extend type Query {
    me: User
    premiumPrices: PremiumPrices!
    users: [User!]!
    premiumPaymentStatus(
      paymentId: String!
    ): PaymentStatus!
  }

  input CreateUserInput {
    name: String!
    email: String!
    role: String!
  }

  input UpdateUserInput {
    name: String
    email: String
    role: String
  }

  input UpdateMyPasswordInput {
    currentPassword: String!
    newPassword: String!
  }

  extend type Mutation {
    login(
      email: String!
      password: String!
    ): AuthPayload!

    register(name: String!, organizationName: String!, email: String!, password: String!): AuthPayload!
    loginWithGoogle(credential: String!): AuthPayload!
    verifyEmail(token: String!): Boolean!
    resendVerificationEmail: Boolean!
    acceptInvitation(token: String!, password: String!): AuthPayload!
    createPremiumCheckout(billingCycle: String!, autoRenew: Boolean!, acceptedAmount: Float!): CheckoutSession!
    cancelPremiumSubscription(id: ID!, expectedStatus: String!): Boolean!
    createPremiumPixPayment(
      billingCycle: String!
      cpfCnpj: String!
      acceptedAmount: Float!
    ): PixPayment!

    createUser(
      input: CreateUserInput!
    ): User!

    updateUser(
      id: ID!
      input: UpdateUserInput!
    ): User!

    deleteUser(id: ID!): Boolean!

    updateMyPassword(
      input: UpdateMyPasswordInput!
    ): Boolean!
  }

`;
