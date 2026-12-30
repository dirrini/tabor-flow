import { gql } from "@apollo/client";

export const LOGIN_MUTATION = gql`
  mutation Login($email: String!, $password: String!) {
    login(email: $email, password: $password) {
      token
      user {
        id
        name
        email
        role
        emailVerified
      }
    }
  }
`;
export const REGISTER_MUTATION = gql`mutation Register($name:String!,$organizationName:String!,$email:String!,$password:String!){register(name:$name,organizationName:$organizationName,email:$email,password:$password){token user{id name email role emailVerified}}}`;
export const GOOGLE_LOGIN_MUTATION = gql`mutation GoogleLogin($credential:String!){loginWithGoogle(credential:$credential){token user{id name email role emailVerified}}}`;

export const VERIFY_EMAIL_MUTATION = gql`
  mutation VerifyEmail($token: String!) {
    verifyEmail(token: $token)
  }
`;

export const RESEND_VERIFICATION_EMAIL_MUTATION = gql`
  mutation ResendVerificationEmail {
    resendVerificationEmail
  }
`;

export const ACCEPT_INVITATION_MUTATION = gql`
  mutation AcceptInvitation($token: String!, $password: String!) {
    acceptInvitation(token: $token, password: $password) {
      token
      user {
        id
        name
        email
        role
        emailVerified
      }
    }
  }
`;

export const ME_QUERY = gql`
  query Me {
    me {
      id
      name
      email
      role
      emailVerified
      tenant {
        id
        name
        slug
        plan
        subscriptionStatus
        premiumExpiresAt
        usage {
          users
          userLimit
          activeProjects
          activeProjectLimit
          consolidatedTimeline
        }
      }
    }
  }
`;

export const PREMIUM_PRICES_QUERY = gql`
  query PremiumPrices {
    premiumPrices { monthly annual }
  }
`;

export const WORKSPACE_BILLING_QUERY = gql`
  query WorkspaceBilling {
    me {
      id
      role
      tenant {
        id
        name
        slug
        plan
        subscriptionStatus
        premiumExpiresAt
        premiumSubscription { id status billingCycle amount }
        usage { users userLimit activeProjects activeProjectLimit consolidatedTimeline }
      }
    }
  }
`;

export const CREATE_PREMIUM_CHECKOUT_MUTATION = gql`
  mutation CreatePremiumCheckout($billingCycle: String!, $amount: Float!) {
    createPremiumCheckout(billingCycle: $billingCycle, autoRenew: true, acceptedAmount: $amount) {
      id
      url
    }
  }
`;

export const CANCEL_PREMIUM_SUBSCRIPTION_MUTATION = gql`
  mutation CancelPremiumSubscription($id: ID!, $status: String!) {
    cancelPremiumSubscription(id: $id, expectedStatus: $status)
  }
`;

export const CREATE_PREMIUM_PIX_PAYMENT_MUTATION = gql`
  mutation CreatePremiumPixPayment(
    $billingCycle: String!
    $cpfCnpj: String!
    $amount: Float!
  ) {
    createPremiumPixPayment(
      billingCycle: $billingCycle
      cpfCnpj: $cpfCnpj
      acceptedAmount: $amount
    ) {
      id
      encodedImage
      payload
      expirationDate
      status
    }
  }
`;

export const PREMIUM_PAYMENT_STATUS_QUERY = gql`
  query PremiumPaymentStatus(
    $paymentId: String!
  ) {
    premiumPaymentStatus(
      paymentId: $paymentId
    ) {
      id
      status
      paid
    }
  }
`;

export const USERS_QUERY = gql`
  query Users {
    users {
      id
      name
      email
      role
    }
  }
`;

export const CREATE_USER_MUTATION = gql`
  mutation CreateUser($input: CreateUserInput!) {
    createUser(input: $input) {
      id
      name
      email
      role
    }
  }
`;

export const UPDATE_USER_MUTATION = gql`
  mutation UpdateUser($id: ID!, $input: UpdateUserInput!) {
    updateUser(id: $id, input: $input) {
      id
      name
      email
      role
    }
  }
`;

export const DELETE_USER_MUTATION = gql`
  mutation DeleteUser($id: ID!) {
    deleteUser(id: $id)
  }
`;

export const UPDATE_MY_PASSWORD_MUTATION = gql`
  mutation UpdateMyPassword($input: UpdateMyPasswordInput!) {
    updateMyPassword(input: $input)
  }
`;
